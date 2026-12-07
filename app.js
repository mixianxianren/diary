'use strict';
/* 每晚日记 —— 所有数据存在本机浏览器（IndexedDB），只在点评/总结/整理时调用 DeepSeek。 */

const VERSION = '1.1.0';
const DEFAULTS = { apiKey: '', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com', contextN: 7, extra: '', noThinking: true };
const MODELS = [
  ['deepseek-flash', 'deepseek-flash（快、便宜，推荐）'],
  ['deepseek-v4-pro', 'deepseek-v4-pro（更聪明，贵约 3 倍）'],
];

/* ---------------------------------------------------------------- 小工具 */
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const WEEK = '日一二三四五六';
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const diaryDay = (d = new Date()) => ymd(new Date(d.getTime() - 4 * 3600e3)); // 凌晨 4 点前算前一天
const parseDay = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const weekday = s => '星期' + WEEK[parseDay(s).getDay()];
const fullTitle = s => `${s} ${weekday(s)}`;
const cnDate = s => { const d = parseDay(s); return `${d.getMonth() + 1}月${d.getDate()}日 · ${weekday(s)}`; };
const hm = iso => { const d = new Date(iso); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const uid = p => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const str = v => (typeof v === 'string' ? v : v == null ? '' : Array.isArray(v) ? v.join('\n') : JSON.stringify(v)).trim();
const isStandalone = () => window.navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const daysAgo = iso => Math.floor((Date.now() - new Date(iso).getTime()) / 864e5);
function groupBy(list, keyFn) {
  const m = new Map();
  for (const x of list) { const k = keyFn(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); }
  return [...m.entries()];
}

let toastTimer;
function toast(msg, ms = 2400) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

/* ---------------------------------------------------------------- 本机存储 */
let dbPromise;
function openDB() {
  if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
    const r = indexedDB.open('nightly-diary', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('entries', { keyPath: 'id' });
      d.createObjectStore('summaries', { keyPath: 'id' });
      d.createObjectStore('kv');
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbPromise;
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const store = async (name, mode = 'readonly') => (await openDB()).transaction(name, mode).objectStore(name);
const db = {
  get: async (s, k) => req((await store(s)).get(k)),
  put: async (s, v, k) => { const o = await store(s, 'readwrite'); return req(k === undefined ? o.put(v) : o.put(v, k)); },
  del: async (s, k) => req((await store(s, 'readwrite')).delete(k)),
  all: async s => req((await store(s)).getAll()),
};

let SETTINGS = null;
async function getSettings() {
  if (!SETTINGS) SETTINGS = { ...DEFAULTS, ...((await db.get('kv', 'settings')) || {}) };
  return SETTINGS;
}
async function saveSettings(patch) {
  SETTINGS = { ...(await getSettings()), ...patch };
  await db.put('kv', SETTINGS, 'settings');
}
const getMemory = async () => (await db.get('kv', 'memory')) || '';
const setMemory = v => db.put('kv', v, 'memory');
const allEntries = async () => (await db.all('entries')).sort((a, b) => b.createdAt.localeCompare(a.createdAt));

async function requestPersist() {
  try { if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist(); } catch (e) { /* 不支持就算了 */ }
}

/* ---------------------------------------------------------------- 提示词（prompts.txt） */
let PROMPTS;
async function loadPrompts() {
  if (PROMPTS) return PROMPTS;
  const text = await (await fetch('prompts.txt')).text();
  const secs = {};
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^========\s*([①②③])/);
    if (m) { cur = m[1]; secs[cur] = []; continue; }
    if (line.startsWith('========')) { cur = null; continue; }
    if (cur) secs[cur].push(line);
  }
  if (!secs['①'] || !secs['②'] || !secs['③']) throw new AppError('提示词文件不完整', '重新联网打开一次试试。');
  PROMPTS = { daily: secs['①'].join('\n').trim(), summary: secs['②'].join('\n').trim(), memory: secs['③'].join('\n').trim() };
  return PROMPTS;
}
const withExtra = (prompt, s) => s.extra?.trim()
  ? `${prompt}\n\n我的额外要求（尽量照做，但不要改变上面规定的 JSON 格式）：\n${s.extra.trim()}`
  : prompt;

/* ---------------------------------------------------------------- DeepSeek */
class AppError extends Error {
  constructor(title, hint = '', detail = '') { super(title); this.title = title; this.hint = hint; this.detail = detail; }
}
const toAppError = e => (e instanceof AppError ? e : new AppError('出错了', '再试一次。', String(e?.message || e)));

function httpError(status, text) {
  let msg = text;
  try { msg = JSON.parse(text).error?.message || text; } catch (e) { /* 不是 JSON */ }
  const low = String(msg).toLowerCase();
  if (status === 401) return new AppError('API key 不对', '去「设置」重新粘贴 key，注意前后不要有空格。', msg);
  if (status === 402) return new AppError('DeepSeek 账户余额不足', '去 platform.deepseek.com 充值后再试。', msg);
  if (status === 429) return new AppError('请求太频繁了', '等一分钟再试。', msg);
  if (low.includes('thinking')) return new AppError('DeepSeek 不认识“关闭深度思考”这个参数', '去「设置 → 高级」取消勾选“关闭深度思考”，再试一次。', msg);
  if (low.includes('model')) return new AppError('模型名不对', '去「设置」把模型改成 deepseek-flash，或者查 DeepSeek 官网文档里现在的模型名。', msg);
  if (status >= 500) return new AppError('DeepSeek 服务器暂时忙', '过几分钟再试。', msg);
  return new AppError(`DeepSeek 返回了错误（${status}）`, '可以把下面的原文拿去问问帮你做这个的人。', msg);
}

async function askAI(system, user) {
  const s = await getSettings();
  if (!s.apiKey.trim()) throw new AppError('还没有填 API key', '去「设置」里粘贴你的 DeepSeek API key。');
  const body = {
    model: s.model,
    response_format: { type: 'json_object' },
    max_tokens: 8000,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
  };
  if (s.noThinking !== false) body.thinking = { type: 'disabled' };
  const url = (s.baseUrl || DEFAULTS.baseUrl).trim().replace(/\/+$/, '') + '/chat/completions';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 180e3);
    let res, text;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.apiKey.trim() },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      text = await res.text();
    } catch (e) {
      if (e.name === 'AbortError') throw new AppError('等了 3 分钟还没有回复', '可能网络不好，稍后再试。');
      throw new AppError('连不上 DeepSeek', '检查一下网络。写的内容已经保存好了，有网的时候再点「让 AI 点评」就行。', String(e?.message || e));
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw httpError(res.status, text);
    let content = '';
    try { content = JSON.parse(text).choices?.[0]?.message?.content || ''; } catch (e) { /* 下面统一处理 */ }
    if (content.trim()) {
      try { return JSON.parse(content); } catch (e) { /* 格式不对，再试一次 */ }
    }
    if (attempt === 2) throw new AppError('AI 这次的回复格式不对', '再点一次试试。', text.slice(0, 600));
  }
}

/* ---------------------------------------------------------------- 日记内容 */
function entryMd(e) {
  return [
    `# ${fullTitle(e.date)}`, '',
    '## 原话', e.raw, '',
    '## 整理后的日记', e.diary || '（还没有）', '',
    ...(e.wins ? ['## 做得好的事', e.wins, ''] : []),
    '## 好时光', e.goodTime || '（还没有）', '',
    '## AI 点评', e.review || '（还没有）',
  ].join('\n');
}

async function analyze(entry) {
  const [P, s, memory, list] = await Promise.all([loadPrompts(), getSettings(), getMemory(), allEntries()]);
  const prev = list.filter(e => e.id !== entry.id && e.createdAt < entry.createdAt).slice(0, Math.max(0, s.contextN));
  const user = [
    `今天是：${fullTitle(entry.date)}`, '',
    '【长期记忆】', memory.trim() || '（还没有）', '',
    '【最近的日记（从新到旧）】', prev.map(entryMd).join('\n\n') || '（还没有，这是第一篇）', '',
    '【今晚说的话（语音转文字）】', entry.raw,
  ].join('\n');
  const r = await askAI(withExtra(P.daily, s), user);
  if (!str(r.review)) throw new AppError('AI 没写出点评', '再点一次试试。', JSON.stringify(r).slice(0, 600));
  const oldAdded = entry.memoryAdded || '';
  Object.assign(entry, {
    diary: str(r.diary), review: str(r.review), wins: str(r.wins), goodTime: str(r.good_time), memoryAdded: str(r.memory),
    status: 'done', analyzedAt: new Date().toISOString(), model: s.model, error: null,
  });
  await db.put('entries', entry);
  // 长期记忆：重新点评时先去掉这篇上次加的，再加这次的
  let mem = memory;
  if (oldAdded && mem.includes(oldAdded)) mem = mem.replace(oldAdded, '').replace(/\n{3,}/g, '\n\n').trim();
  if (entry.memoryAdded) mem = (mem.trimEnd() + '\n' + entry.memoryAdded).trim();
  if (mem !== memory) await setMemory(mem);
  return entry;
}

/* ---------------------------------------------------------------- Markdown（只支持点评里会用到的几种） */
function md(src) {
  const lines = esc(src || '').split(/\r?\n/);
  const inline = s => s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>');
  let html = '', list = null, para = [];
  const flushP = () => { if (para.length) { html += '<p>' + para.map(inline).join('<br>') + '</p>'; para = []; } };
  const flushL = () => { if (list) { html += `<${list.t}>` + list.items.map(i => `<li>${inline(i)}</li>`).join('') + `</${list.t}>`; list = null; } };
  for (const raw of lines) {
    const l = raw.trimEnd();
    let m;
    if (!l.trim()) { flushP(); flushL(); continue; }
    if ((m = l.match(/^(#{1,6})\s+(.*)$/))) { flushP(); flushL(); const lv = m[1].length <= 2 ? 3 : 4; html += `<h${lv}>${inline(m[2])}</h${lv}>`; continue; }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(l)) { flushP(); flushL(); html += '<hr>'; continue; }
    if ((m = l.match(/^\s*[-*•]\s+(.*)$/))) { flushP(); if (list?.t !== 'ul') { flushL(); list = { t: 'ul', items: [] }; } list.items.push(m[1]); continue; }
    if ((m = l.match(/^\s*\d+[.)、]\s*(.*)$/))) { flushP(); if (list?.t !== 'ol') { flushL(); list = { t: 'ol', items: [] }; } list.items.push(m[1]); continue; }
    flushL(); para.push(l);
  }
  flushP(); flushL();
  return html;
}
const firstText = s => {
  const lines = (s || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  const body = lines.find(x => !x.startsWith('#')) || lines[0] || '';
  return body.replace(/^([-*•]|\d+[.)、])\s*/, '').replace(/\*\*/g, '');
};

/* ---------------------------------------------------------------- 好时光 */
function parseGT(line) {
  const s = line.trim().replace(/^[-*•]\s*/, '');
  if (!s || s.startsWith('|---')) return null;
  const parts = s.split(/[｜|]/).map(x => x.trim()).filter(Boolean);
  if (!parts.length) return null;
  const m = parts[0].match(/^(\d{4}-\d{2}-\d{2})\s*(.*)$/);
  const g = { date: m ? m[1] : '', what: m ? m[2] : parts[0], score: null, energy: null, flow: false, note: [] };
  for (const p of parts.slice(1)) {
    let x;
    if ((x = p.match(/^投入\s*([1-5])/))) g.score = +x[1];
    else if ((x = p.match(/^能量\s*([＋+0－\-−])/))) g.energy = /[＋+]/.test(x[1]) ? 1 : x[1] === '0' ? 0 : -1;
    else if (/^心流/.test(p)) g.flow = /[✔✓]|是/.test(p);
    else g.note.push(p);
  }
  g.note = g.note.join('｜');
  return g;
}
const gtLines = text => (text || '').split(/\r?\n/).map(parseGT).filter(Boolean);
function gtItem(g) {
  const cls = g.energy === 1 ? 'plus' : g.energy === -1 ? 'minus' : '';
  const tags = [];
  if (g.score) tags.push(`<span class="tag">投入 <span class="dots">${'●'.repeat(g.score)}${'○'.repeat(5 - g.score)}</span></span>`);
  if (g.energy !== null) tags.push(`<span class="tag ${cls}">${g.energy === 1 ? '充电 ＋' : g.energy === -1 ? '抽干 －' : '能量 0'}</span>`);
  if (g.flow) tags.push('<span class="tag flow">心流 ✔</span>');
  return `<div class="gt-item ${cls}"><div class="gt-what">${esc(g.what)}</div><div class="gt-tags">${tags.join('')}</div>${g.note ? `<div class="gt-note">${esc(g.note)}</div>` : ''}</div>`;
}
const gtList = text => { const l = gtLines(text); return l.length ? `<div class="gt">${l.map(gtItem).join('')}</div>` : `<div class="prose">${esc(text)}</div>`; };

/* ---------------------------------------------------------------- 做得好的事 */
const cleanItem = s => s.trim().replace(/^([-*•]|\d+[.)、])\s*/, '').replace(/\*\*/g, '').trim();
function parseWin(line) {
  const s = cleanItem(line);
  if (!s) return null;
  const i = s.search(/[｜|]/);
  return i < 0 ? { what: s, why: '' } : { what: s.slice(0, i).trim(), why: s.slice(i + 1).replace(/^[｜|]\s*/, '').trim() };
}
/* 这篇日记里做得好的事：有 wins 就用；以前的日记没有，就从点评的「✅ 今天做成的事」里取 */
function winsOf(e) {
  if (e.wins) return e.wins.split(/\r?\n/).map(parseWin).filter(Boolean);
  const m = (e.review || '').match(/#+\s*✅[^\n]*\n([\s\S]*?)(?=\n#+\s|$)/);
  if (!m) return [];
  return m[1].split(/\r?\n/).filter(l => /^\s*([-*•]|\d+[.)、])\s+/.test(l)).map(l => ({ what: cleanItem(l), why: '', fromReview: true }));
}
/* 所有日记的做得好的事，从新到旧，同一天的几篇合在一起 */
const allWins = all => all.flatMap(e => winsOf(e).map(w => ({ ...w, date: e.date, id: e.id })));
function winsTable(rows) {
  let h = '<table class="wins"><tbody>', last = '';
  for (const w of rows) {
    const d = parseDay(w.date);
    const first = w.date !== last;
    last = w.date;
    h += `<tr class="${first ? 'first' : ''}" data-act="open" data-id="${w.id}"><td class="wd">${first ? `<b>${d.getMonth() + 1}/${d.getDate()}</b><span>周${WEEK[d.getDay()]}</span>` : ''}</td>
      <td><div class="ww">${esc(w.what)}</div>${w.why ? `<div class="wy">${esc(w.why)}</div>` : ''}</td></tr>`;
  }
  return h + '</tbody></table>';
}
function winsByMonth(rows) {
  return groupBy(rows, w => w.date.slice(0, 7)).map(([m, list]) =>
    `<h3>${+m.slice(0, 4)}年${+m.slice(5)}月 <span class="muted small">${list.length} 件</span></h3>${winsTable(list)}`).join('');
}
async function openWins() {
  const rows = allWins(await allEntries());
  const days = new Set(rows.map(w => w.date)).size;
  sheet('做得好的事', `
    <div class="card"><div class="muted small">从第一篇日记起，一共 ${rows.length} 件，${days} 天。点某一行可以打开那天的日记。</div>
      ${rows.length ? winsByMonth(rows) : '<p class="muted">还没有记录。</p>'}</div>
    <div class="row" style="margin:8px 0 20px"><button class="btn" data-act="export-wins">导出表格（Excel / Numbers 能打开）</button></div>`, { kind: 'wins' });
}
async function exportWins() {
  const rows = allWins((await allEntries()).reverse()); // 表格按时间从旧到新
  const cell = s => `"${String(s).replace(/"/g, '""')}"`;
  const csv = '﻿日期,星期,做得好的事,好在哪里\r\n' + rows.map(w => [w.date, weekday(w.date), w.what, w.why].map(cell).join(',')).join('\r\n');
  await shareFile(`做得好的事-${ymd(new Date())}.csv`, csv, 'text/csv');
}

/* ---------------------------------------------------------------- 状态 */
const state = {
  tab: 'today',
  working: null,     // { kind: 'entry'|'summary'|'tidy', id, n, start, label }
  lastError: null,   // { kind, id, n, err }
  lastDone: null,    // 刚点评完的日记 id
  historyQuery: '',
  pendingTidy: null,
  updating: false,
  reg: null,
};
let sheetCtx = null;

/* ---------------------------------------------------------------- 通用片段 */
function setTop(title, sub) { $('#top').innerHTML = `<h1>${esc(title)}</h1>${sub ? `<div class="sub">${esc(sub)}</div>` : ''}`; }
function view(h) { $('#view').innerHTML = h; }
const workingCard = () => `<div class="card"><div class="working"><div class="spinner"></div><div><b>${esc(state.working.label)}</b>
  <div class="muted small">已经 <span id="elapsed">${Math.round((Date.now() - state.working.start) / 1000)}</span> 秒，一般十几到几十秒。可以先去别的页面看看。</div></div></div></div>`;
function errorNotice(err) {
  return `<div class="notice err"><b>${esc(err.title)}</b>${esc(err.hint)}
    ${err.detail ? `<details class="fold"><summary>DeepSeek 的原话</summary><div class="tiny prose">${esc(err.detail)}</div></details>` : ''}</div>`;
}
function errorCard(le) {
  const retry = le.kind === 'entry' ? `data-act="retry" data-id="${le.id}"` : le.kind === 'summary' ? `data-act="summary" data-n="${le.n}"` : 'data-act="tidy-mem"';
  return `${errorNotice(le.err)}<div class="row" style="margin:-4px 0 12px">
    <button class="btn small primary" ${retry}>再试一次</button><button class="btn small ghost" data-act="dismiss-error">先不管</button>
    ${le.kind === 'entry' ? '<span class="tiny muted">写的内容已经存在「日记」里了</span>' : ''}</div>`;
}
function entryBody(e) {
  let h = '';
  if (e.status !== 'done') h += `<div class="notice warn"><b>还没有 AI 点评</b>${esc(e.error ? '上次没成功：' + e.error : '有网的时候点下面的按钮就行。')}</div>`;
  if (e.review) h += `<div class="md">${md(e.review)}</div>`;
  if (e.wins) h += `<details class="fold" open><summary>🌟 做得好的事（存进永久记录）</summary><div>${winsTable(winsOf(e).map(w => ({ ...w, date: e.date, id: e.id })))}</div></details>`;
  if (e.goodTime) h += `<details class="fold" open><summary>好时光</summary><div>${gtList(e.goodTime)}</div></details>`;
  if (e.diary) h += `<details class="fold"><summary>整理后的日记</summary><div class="prose">${esc(e.diary)}</div></details>`;
  h += `<details class="fold" ${e.status === 'done' ? '' : 'open'}><summary>我说的原话</summary><div class="prose">${esc(e.raw)}</div></details>`;
  if (e.memoryAdded) h += `<details class="fold"><summary>AI 新记住的事</summary><div class="md">${md(e.memoryAdded)}</div></details>`;
  return h;
}
function itemRow(e) {
  const d = parseDay(e.date);
  const pv = (e.diary || e.raw).replace(/\s+/g, ' ').slice(0, 90);
  return `<div class="item" data-act="open" data-id="${e.id}"><div class="d"><b>${d.getDate()}</b><span>周${WEEK[d.getDay()]}</span></div>
    <div class="t"><div class="tl">${hm(e.createdAt)}${e.status !== 'done' ? '<span class="badge">待点评</span>' : ''}</div><div class="pv">${esc(pv)}</div></div></div>`;
}

/* ---------------------------------------------------------------- 今天 */
function installCard() {
  return `<div class="notice warn"><b>先把它装到主屏幕</b>
    <ol class="steps"><li>点 Safari 底部的「分享」按钮（方框加向上的箭头）</li><li>往下找「添加到主屏幕」，点「添加」</li>
    <li>从主屏幕的「每晚日记」图标打开。<b>第一次打开时保持联网</b>，看到“已可离线使用”就装好了</li></ol>
    <div class="small">在 Safari 里填的设置和日记，主屏幕版本里看不到，所以请装好以后再开始用。</div>
    <div class="row" style="margin-top:6px"><button class="btn ghost small" data-act="hide-install">知道了，先在这里看看</button></div></div>`;
}
async function viewToday() {
  const [s, all, lastBackup] = await Promise.all([getSettings(), allEntries(), db.get('kv', 'lastBackup')]);
  const day = diaryDay();
  const todays = all.filter(e => e.date === day);
  setTop('今天', cnDate(day));
  let h = '';
  if (isIOS() && !isStandalone() && !localStorage.getItem('hideInstall')) h += installCard();
  if (!s.apiKey.trim()) {
    h += `<div class="notice info"><b>先填 DeepSeek API key</b>有了它，AI 才能帮你点评。没填也可以先记，之后再补点评。
      <div class="row" style="margin-top:8px"><button class="btn small primary" data-act="tab" data-tab="settings">去设置</button></div></div>`;
  }
  if (all.length >= 10 && (!lastBackup || daysAgo(lastBackup) > 30)) {
    h += `<div class="notice warn"><b>${lastBackup ? `已经 ${daysAgo(lastBackup)} 天没备份了` : '还没有备份过'}</b>日记只存在这台手机里，导出一份更安心。
      <div class="row" style="margin-top:8px"><button class="btn small" data-act="tab" data-tab="settings">去备份</button></div></div>`;
  }
  if (state.working?.kind === 'entry') h += workingCard();
  if (state.lastError?.kind === 'entry') h += errorCard(state.lastError);
  const done = state.lastDone && all.find(e => e.id === state.lastDone);
  if (done) {
    h += `<div class="card"><div class="row"><b>${esc(cnDate(done.date))} · ${hm(done.createdAt)}</b><span class="spacer"></span>
      <button class="btn ghost small" data-act="dismiss-done">收起</button></div>${entryBody(done)}</div>`;
  }
  if (state.working?.kind !== 'entry') {
    const ph = todays.length ? '还想补充点什么？' : '今天过得怎么样？&#10;&#10;点键盘上的 🎤，想到哪说到哪。';
    h += `<div class="card writer"><textarea id="write" class="write" placeholder="${ph}"></textarea>
      <div class="meta"><span id="count">0 字</span><span>草稿自动保存</span></div></div>
      <button class="btn primary block" data-act="submit">保存，让 AI 点评</button>
      <div class="row" style="justify-content:center;margin-top:4px"><button class="btn ghost small" data-act="submit-only">只保存，先不点评</button></div>`;
  }
  const others = todays.filter(e => e.id !== state.lastDone && e.id !== state.working?.id);
  if (others.length) h += `<div class="section-title">今天记过的</div><div class="list">${others.map(itemRow).join('')}</div>`;
  view(h);
  const ta = $('#write');
  if (ta) { ta.value = localStorage.getItem('draft') || ''; updateCount(); }
}
function updateCount() {
  const ta = $('#write'), c = $('#count');
  if (ta && c) c.textContent = `${ta.value.replace(/\s/g, '').length} 字`;
}
async function submit(withAI) {
  if (state.working) return;
  const ta = $('#write');
  const raw = (ta?.value || '').trim();
  if (!raw) { toast('先说点什么吧'); return; }
  const now = new Date();
  const entry = { id: uid('e'), date: diaryDay(now), createdAt: now.toISOString(), raw, status: 'pending' };
  await db.put('entries', entry);
  localStorage.removeItem('draft');
  requestPersist();
  state.lastError = null;
  if (!withAI) { state.lastDone = entry.id; toast('已保存'); render(); return; }
  runAnalyze(entry);
}
async function runAnalyze(entry) {
  if (state.working) { toast('上一个还没完成，稍等一下'); return; }
  state.working = { kind: 'entry', id: entry.id, start: Date.now(), label: 'DeepSeek 正在读你的日记…' };
  state.lastError = null;
  state.lastDone = null;
  refresh(['today', 'history'], entry.id);
  try {
    await analyze(entry);
    state.lastDone = entry.id;
  } catch (e) {
    const err = toAppError(e);
    state.lastError = { kind: 'entry', id: entry.id, err };
    entry.status = entry.review ? 'done' : 'pending';
    entry.error = err.title;
    await db.put('entries', entry);
  } finally {
    state.working = null;
  }
  refresh(['today', 'history'], entry.id);
}
/* 后台任务结束后，只刷新跟它有关的页面，免得冲掉你正在填的东西 */
function refresh(tabs, entryId) {
  if (sheetCtx?.id && sheetCtx.id === entryId && !sheetCtx.editing) openEntry(entryId);
  else if (sheetCtx?.kind === 'tidy-wait') { /* 整理记忆的预览会自己打开 */ }
  if (tabs.includes(state.tab)) render();
}

/* ---------------------------------------------------------------- 日记列表 */
async function viewHistory() {
  const all = await allEntries();
  setTop('日记', all.length ? `一共 ${all.length} 篇` : '');
  view(`<input type="search" id="hq" placeholder="搜索日记里的字" value="${esc(state.historyQuery)}"><div id="hlist"></div>`);
  renderHistoryList(all);
}
async function renderHistoryList(all) {
  all = all || await allEntries();
  const q = state.historyQuery.trim();
  const list = q ? all.filter(e => [e.raw, e.diary, e.review, e.goodTime].some(x => (x || '').includes(q))) : all;
  let h = '';
  if (!all.length) h = '<div class="empty">还没有日记。<br>今晚去「今天」写第一篇吧。</div>';
  else if (!list.length) h = `<div class="empty">没找到包含“${esc(q)}”的日记</div>`;
  for (const [ym, es] of groupBy(list, e => e.date.slice(0, 7))) {
    h += `<div class="section-title">${+ym.slice(0, 4)}年${+ym.slice(5)}月 · ${es.length} 篇</div><div class="list">${es.map(itemRow).join('')}</div>`;
  }
  const box = $('#hlist');
  if (box) box.innerHTML = h;
}

/* ---------------------------------------------------------------- 弹出页 */
function sheet(title, body, ctx = {}) {
  sheetCtx = ctx;
  const el = $('#sheet');
  el.innerHTML = `<div class="bar"><button class="btn ghost" data-act="close-sheet">‹ 返回</button><h2>${esc(title)}</h2><span style="min-width:64px"></span></div><div class="body">${body}</div>`;
  if (el.hidden) { el.hidden = false; el.scrollTop = 0; }
  document.body.style.overflow = 'hidden';
}
function hideSheet() { $('#sheet').hidden = true; sheetCtx = null; document.body.style.overflow = ''; }
function closeSheet() { hideSheet(); render(); }

async function openEntry(id) {
  const e = await db.get('entries', id);
  if (!e) { closeSheet(); return; }
  const busy = !!state.working;
  const mine = state.working?.id === id;
  sheet(cnDate(e.date), `
    <div class="card"><div class="muted small" style="margin-bottom:8px">${hm(e.createdAt)} 记录${e.model ? ` · ${esc(e.model)} 点评` : ''}</div>
      ${mine ? workingCard() : ''}${state.lastError?.kind === 'entry' && state.lastError.id === id ? errorNotice(state.lastError.err) : ''}${entryBody(e)}</div>
    <div class="row" style="margin:8px 0 20px">
      <button class="btn primary" data-act="retry" data-id="${id}" ${busy ? 'disabled' : ''}>${e.status === 'done' ? '让 AI 重新点评' : '让 AI 点评'}</button>
      <button class="btn" data-act="edit-raw" data-id="${id}" ${busy ? 'disabled' : ''}>修改原话</button>
      <span class="spacer"></span>
      <button class="btn danger" data-act="delete" data-id="${id}" ${mine ? 'disabled' : ''}>删除</button>
    </div>`, { id });
}
async function editRaw(id) {
  const e = await db.get('entries', id);
  sheet('修改原话', `<div class="card"><textarea id="raw-edit" class="write">${esc(e.raw)}</textarea></div>
    <div class="row"><button class="btn primary" data-act="save-raw" data-id="${id}">保存</button><button class="btn" data-act="open" data-id="${id}">取消</button></div>`,
  { id, editing: true });
}

/* ---------------------------------------------------------------- 回顾 */
async function viewReview() {
  const [all, sums] = await Promise.all([allEntries(), db.all('summaries')]);
  sums.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  setTop('回顾', '看看这段时间的自己');
  const since = ymd(new Date(Date.now() - 30 * 864e5));
  const recent = all.filter(e => e.date >= since);
  const byDay = groupBy(recent.filter(e => e.goodTime), e => e.date);
  const gts = recent.flatMap(e => gtLines(e.goodTime));
  const busy = !!state.working;
  let h = `<div class="card"><h2>阶段总结</h2><p class="muted small">让 AI 读最近的日记，写做成的事、变化、好时光复盘、反复出现的卡点和接下来的一个小实验。</p>
    ${state.working?.kind === 'summary' ? workingCard() : `<div class="row" style="margin-top:8px">
      <button class="btn primary" data-act="summary" data-n="7" ${busy ? 'disabled' : ''}>总结最近 7 篇</button>
      <button class="btn" data-act="summary" data-n="30" ${busy ? 'disabled' : ''}>最近 30 篇</button></div>`}</div>`;
  if (state.lastError?.kind === 'summary') h += errorCard(state.lastError);
  const wins = allWins(all);
  h += `<div class="card"><h2>🌟 做得好的事 <span class="muted small">永久记录</span></h2>
    ${wins.length ? `<div class="muted small">一共 ${wins.length} 件，${new Set(wins.map(w => w.date)).size} 天</div>${winsTable(wins.slice(0, 8))}
      <div class="row" style="margin-top:10px"><button class="btn small" data-act="open-wins">查看全部 ${wins.length} 件 ›</button></div>`
    : '<p class="muted small">每晚点评时，AI 会把你当天做得好的事记到这里，从第一天起一直留着，可以导出成表格。</p>'}</div>`;
  if (sums.length) {
    h += `<div class="section-title">以前的总结</div><div class="list">${sums.map(x => `<div class="item" data-act="open-summary" data-id="${x.id}">
      <div class="t"><div class="tl">${x.from.slice(5).replace('-', '/')} – ${x.to.slice(5).replace('-', '/')} · ${x.n} 篇</div><div class="pv">${esc(firstText(x.text))}</div></div></div>`).join('')}</div>`;
  }
  h += `<div class="card"><h2>好时光日志 <span class="muted small">最近 30 天</span></h2>
    <div class="stats"><div><b>${new Set(recent.map(e => e.date)).size}</b><span>记录天数</span></div><div><b>${gts.filter(g => g.flow).length}</b><span>心流</span></div>
    <div><b>${gts.filter(g => g.energy === 1).length}</b><span>充电的事</span></div><div><b>${gts.filter(g => g.energy === -1).length}</b><span>抽干的事</span></div></div>
    ${byDay.length ? byDay.map(([d, es]) => `<h3>${esc(cnDate(d))}</h3>${es.map(e => gtList(e.goodTime)).join('')}`).join('')
    : '<p class="muted small">记几天以后，这里会列出每天做过的事、投入度、能量和心流。</p>'}</div>`;
  view(h);
}
async function runSummary(n) {
  if (state.working) return;
  const all = await allEntries();
  const list = all.filter(e => e.status === 'done' || e.raw).slice(0, n);
  if (!list.length) { toast('还没有日记可以总结'); return; }
  state.working = { kind: 'summary', n, start: Date.now(), label: `正在总结最近 ${list.length} 篇日记…` };
  state.lastError = null;
  refresh(['review']);
  try {
    const [P, s, memory] = await Promise.all([loadPrompts(), getSettings(), getMemory()]);
    const user = `【长期记忆】\n${memory.trim() || '（还没有）'}\n\n【日记（从新到旧，共 ${list.length} 篇）】\n${list.map(entryMd).join('\n\n')}`;
    const r = await askAI(withExtra(P.summary, s), user);
    const text = str(r.summary);
    if (!text) throw new AppError('AI 没写出总结', '再试一次。', JSON.stringify(r).slice(0, 600));
    const sum = { id: uid('s'), createdAt: new Date().toISOString(), n: list.length, from: list[list.length - 1].date, to: list[0].date, text };
    await db.put('summaries', sum);
    state.working = null;
    refresh(['review']);
    if (state.tab === 'review') openSummary(sum.id); else toast('总结写好了，在「回顾」里');
  } catch (e) {
    state.working = null;
    state.lastError = { kind: 'summary', n, err: toAppError(e) };
    refresh(['review']);
  }
}
async function openSummary(id) {
  const x = await db.get('summaries', id);
  if (!x) return;
  sheet(`${x.from.slice(5).replace('-', '/')} – ${x.to.slice(5).replace('-', '/')} 总结`, `
    <div class="card"><div class="muted small" style="margin-bottom:8px">${x.n} 篇日记 · ${x.createdAt.slice(0, 10)} 生成</div><div class="md">${md(x.text)}</div></div>
    <div class="row" style="margin:8px 0 20px"><button class="btn" data-act="share-summary" data-id="${id}">导出</button><span class="spacer"></span>
    <button class="btn danger" data-act="delete-summary" data-id="${id}">删除</button></div>`, { summary: id });
}

/* ---------------------------------------------------------------- 设置 */
async function viewSettings() {
  const [s, memory, all, backup, lastBackup] = await Promise.all([getSettings(), getMemory(), allEntries(), db.get('kv', 'memoryBackup'), db.get('kv', 'lastBackup')]);
  setTop('设置', '所有数据只存在这台手机上');
  const custom = !MODELS.some(m => m[0] === s.model);
  const busy = !!state.working;
  view(`
  <div class="card"><h2>DeepSeek</h2>
    <label class="field" for="s-key">API key</label>
    <div class="inputwrap"><input id="s-key" type="password" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="sk-…" value="${esc(s.apiKey)}">
      <button class="btn small" data-act="toggle-key">显示</button></div>
    <div class="tiny muted" style="margin-top:4px">在 platform.deepseek.com 左边「API keys」里创建。只存在这台手机里，备份文件里也不会有它。</div>
    <label class="field" for="s-model">模型</label>
    <select id="s-model">${MODELS.map(([v, l]) => `<option value="${v}" ${v === s.model ? 'selected' : ''}>${l}</option>`).join('')}
      <option value="__custom" ${custom ? 'selected' : ''}>自己填写…</option></select>
    <input id="s-model-custom" type="text" autocapitalize="off" spellcheck="false" placeholder="模型名" value="${custom ? esc(s.model) : ''}" style="margin-top:8px;${custom ? '' : 'display:none'}">
    <details class="fold"><summary>高级</summary><div>
      <label class="field" for="s-extra">给 AI 的额外要求（每次点评、总结都会带上）</label>
      <textarea id="s-extra" rows="3" placeholder="比如：说话再简短一点；多一点幽默；称呼我小明">${esc(s.extra)}</textarea>
      <label class="field" for="s-n">每次点评参考最近几篇日记（0–30）</label>
      <input id="s-n" type="number" inputmode="numeric" min="0" max="30" value="${s.contextN}">
      <label class="field" for="s-url">接口地址</label>
      <input id="s-url" type="text" autocapitalize="off" spellcheck="false" value="${esc(s.baseUrl)}">
      <label class="row small" style="margin-top:12px;flex-wrap:nowrap"><input id="s-nothink" type="checkbox" ${s.noThinking !== false ? 'checked' : ''} style="width:auto">
        <span>关闭深度思考（更快更省钱；如果报错提到 thinking，就取消勾选）</span></label>
    </div></details>
    <div class="row" style="margin-top:14px"><button class="btn primary" data-act="save-settings">保存</button>
      <button class="btn" data-act="test-key" ${busy ? 'disabled' : ''}>测试连接</button></div>
    <div id="test-result"></div>
  </div>

  <div class="card"><h2>长期记忆</h2>
    <p class="muted small">AI 每晚会把值得长期记住的事加在这里，以后点评都会参考。记错了可以直接改，改完点保存。</p>
    <textarea id="s-mem" class="mem" placeholder="还没有内容。写几篇日记以后，AI 会慢慢了解你。">${esc(memory)}</textarea>
    ${state.working?.kind === 'tidy' ? workingCard() : ''}${state.lastError?.kind === 'tidy' ? errorCard(state.lastError) : ''}
    <div class="row" style="margin-top:10px"><button class="btn primary" data-act="save-mem">保存修改</button>
      <button class="btn" data-act="tidy-mem" ${busy ? 'disabled' : ''}>让 AI 整理</button>
      ${backup ? '<button class="btn ghost small" data-act="restore-mem">恢复整理前的版本</button>' : ''}</div>
    <div class="tiny muted" style="margin-top:6px">越积越长时（比如每个月一次）点「让 AI 整理」：去重、合并，先给你看，确认了才替换。</div>
  </div>

  <div class="card"><h2>备份</h2>
    <p class="muted small">日记只存在这台手机的这个 App 里。删掉主屏幕图标，或者在系统设置里清除 Safari 网站数据，日记都会丢。建议每月导出一次，选「存储到文件」或发到电脑。</p>
    <div class="kv"><span>日记</span><span>${all.length} 篇</span>
      <span>上次备份</span><span>${lastBackup ? `${lastBackup.slice(0, 10)}（${daysAgo(lastBackup)} 天前）` : '还没备份过'}</span>
      <span>存储保护</span><span id="persist">…</span><span>离线可用</span><span id="offline">…</span></div>
    <div class="row" style="margin-top:12px"><button class="btn primary" data-act="export-json">导出备份</button>
      <button class="btn" data-act="export-md">导出成文字</button></div>
    <div class="row" style="margin-top:6px"><button class="btn ghost small" data-act="import">从备份恢复…</button>
      <input id="importfile" type="file" accept=".json,application/json" hidden></div>
  </div>

  <div class="card"><h2>关于</h2>
    <p class="small muted">每晚日记 v${VERSION}。只有在你点「让 AI 点评 / 总结 / 整理 / 测试连接」时，才会把相关内容发给 DeepSeek；其余什么都不上传。</p>
    ${isStandalone() ? '' : '<p class="small">提示：请从主屏幕图标打开使用，在浏览器里填的内容和主屏幕版本是分开的。</p>'}
    <div class="row"><button class="btn ghost small" data-act="check-update">检查更新</button></div>
  </div>`);
  try { $('#persist').textContent = (await navigator.storage?.persisted?.()) ? '已开启 ✓' : '未开启（手机空间很紧张时，系统可能清理，记得备份）'; } catch (e) { $('#persist').textContent = '不支持'; }
  $('#offline').textContent = navigator.serviceWorker?.controller ? '已就绪 ✓' : '还没有（联网打开一次就好）';
}
function readSettingsForm() {
  const sel = $('#s-model').value;
  const model = sel === '__custom' ? $('#s-model-custom').value.trim() : sel;
  const n = Math.min(30, Math.max(0, parseInt($('#s-n').value, 10) || 0));
  return {
    apiKey: $('#s-key').value.trim(),
    model: model || DEFAULTS.model,
    contextN: n,
    extra: $('#s-extra').value.trim(),
    baseUrl: $('#s-url').value.trim() || DEFAULTS.baseUrl,
    noThinking: $('#s-nothink').checked,
  };
}
async function testKey() {
  await saveSettings(readSettingsForm());
  const box = $('#test-result');
  box.innerHTML = '<div class="working" style="margin-top:12px"><div class="spinner"></div><span>正在连接 DeepSeek…</span></div>';
  const t0 = Date.now();
  try {
    await askAI('这是一次连接测试。只输出 JSON：{"ok": true}', '测试');
    box.innerHTML = `<div class="notice info"><b>连接正常 ✓</b>用时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒，设置已保存。</div>`;
  } catch (e) {
    box.innerHTML = errorNotice(toAppError(e));
  }
}
async function runTidy() {
  if (state.working) return;
  const memory = ($('#s-mem')?.value ?? await getMemory()).trim();
  if (!memory) { toast('长期记忆还是空的'); return; }
  await setMemory(memory);
  state.working = { kind: 'tidy', start: Date.now(), label: '正在整理长期记忆…' };
  state.lastError = null;
  refresh(['settings']);
  try {
    const [P, s] = await Promise.all([loadPrompts(), getSettings()]);
    const r = await askAI(P.memory, `【长期记忆】\n${memory}`);
    const next = str(r.memory);
    if (!next) throw new AppError('AI 没给出整理结果', '再试一次。', JSON.stringify(r).slice(0, 600));
    state.working = null;
    state.pendingTidy = { old: memory, next };
    refresh(['settings']);
    sheet('整理后的长期记忆', `<div class="notice info">先看看整理得对不对。替换后，旧版会留一份，可以在设置里恢复。</div>
      <div class="card"><div class="md">${md(next)}</div></div>
      <div class="row" style="margin:8px 0 20px"><button class="btn primary" data-act="apply-tidy">用这个版本替换</button><button class="btn" data-act="close-sheet">不用了</button></div>`, { kind: 'tidy' });
  } catch (e) {
    state.working = null;
    state.lastError = { kind: 'tidy', err: toAppError(e) };
    refresh(['settings']);
  }
}

/* ---------------------------------------------------------------- 备份 */
async function shareFile(name, text, type) {
  const file = new File([text], name, { type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return true; } catch (e) { if (e.name === 'AbortError') return false; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
  return true;
}
async function exportJSON() {
  const s = { ...(await getSettings()) };
  delete s.apiKey;
  const data = {
    app: 'nightly-diary', format: 1, version: VERSION, exportedAt: new Date().toISOString(), settings: s,
    memory: await getMemory(), memoryBackup: (await db.get('kv', 'memoryBackup')) || null,
    entries: await db.all('entries'), summaries: await db.all('summaries'),
  };
  if (await shareFile(`每晚日记备份-${ymd(new Date())}.json`, JSON.stringify(data, null, 1), 'application/json')) {
    await db.put('kv', new Date().toISOString(), 'lastBackup');
    toast('备份已导出');
    render();
  }
}
async function exportMD() {
  const list = (await allEntries()).reverse();
  const memory = await getMemory();
  const text = `# 每晚日记\n\n导出于 ${new Date().toLocaleString('zh-CN')}，共 ${list.length} 篇。\n\n## 长期记忆\n\n${memory || '（空）'}\n\n---\n\n`
    + list.map(entryMd).join('\n\n---\n\n');
  await shareFile(`每晚日记-${ymd(new Date())}.md`, text, 'text/markdown');
}
async function importFile(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch (e) { toast('这不是有效的备份文件'); return; }
  if (data?.app !== 'nightly-diary') { toast('这不是每晚日记的备份文件'); return; }
  const have = new Set((await db.all('entries')).map(e => e.id));
  let added = 0;
  for (const e of data.entries || []) if (e?.id && !have.has(e.id)) { await db.put('entries', e); added++; }
  const haveS = new Set((await db.all('summaries')).map(e => e.id));
  for (const x of data.summaries || []) if (x?.id && !haveS.has(x.id)) await db.put('summaries', x);
  if (data.memory) {
    const cur = await getMemory();
    if (!cur.trim()) await setMemory(data.memory);
    else if (cur.trim() !== data.memory.trim() && confirm('要用备份里的长期记忆替换现在的吗？\n点「取消」就保留现在的。')) await setMemory(data.memory);
  }
  if (data.settings) {
    const { apiKey, ...rest } = data.settings;
    await saveSettings(rest);
  }
  toast(`恢复好了：新增 ${added} 篇日记`);
  render();
}

/* ---------------------------------------------------------------- 离线缓存和更新 */
function setupSW() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').then(reg => {
    state.reg = reg;
    if (reg.waiting && navigator.serviceWorker.controller) showUpdate();
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      if (!w) return;
      w.addEventListener('statechange', () => {
        if (w.state !== 'installed') return;
        if (navigator.serviceWorker.controller) showUpdate();
        else toast('已可离线使用 ✓ 以后不联网也能打开', 3500);
      });
    });
  }).catch(() => { /* 本地直接打开文件时没有离线缓存，不影响使用 */ });
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (state.updating) location.reload(); });
}
function showUpdate() {
  if ($('#upd')) return;
  const b = document.createElement('button');
  b.id = 'upd';
  b.className = 'btn primary small update';
  b.dataset.act = 'apply-update';
  b.textContent = '有新版本，点这里更新';
  document.body.appendChild(b);
}

/* ---------------------------------------------------------------- 事件 */
const ACT = {
  tab: el => { state.tab = el.dataset.tab; hideSheet(); render(); window.scrollTo(0, 0); },
  submit: () => submit(true),
  'submit-only': () => submit(false),
  retry: async (el, id) => { const e = await db.get('entries', id); if (e) runAnalyze(e); },
  'dismiss-error': () => { state.lastError = null; render(); },
  'dismiss-done': () => { state.lastDone = null; render(); },
  open: (el, id) => openEntry(id),
  'edit-raw': (el, id) => editRaw(id),
  'save-raw': async (el, id) => {
    const e = await db.get('entries', id);
    const v = $('#raw-edit').value.trim();
    if (!v) { toast('原话不能是空的'); return; }
    e.raw = v;
    await db.put('entries', e);
    toast('已保存。想让点评跟着变，就点「让 AI 重新点评」', 3200);
    openEntry(id);
  },
  delete: async (el, id) => {
    if (!confirm('确定删除这篇日记吗？删除后找不回来。')) return;
    const e = await db.get('entries', id);
    await db.del('entries', id);
    if (e?.memoryAdded && confirm('这篇日记当时让 AI 记住了一些事，要从长期记忆里一起删掉吗？')) {
      const mem = await getMemory();
      if (mem.includes(e.memoryAdded)) await setMemory(mem.replace(e.memoryAdded, '').replace(/\n{3,}/g, '\n\n').trim());
    }
    if (state.lastDone === id) state.lastDone = null;
    if (state.lastError?.id === id) state.lastError = null;
    closeSheet();
    toast('已删除');
  },
  'close-sheet': () => closeSheet(),
  'open-wins': () => openWins(),
  'export-wins': () => exportWins(),
  summary: el => runSummary(+el.dataset.n),
  'open-summary': (el, id) => openSummary(id),
  'share-summary': async (el, id) => {
    const x = await db.get('summaries', id);
    await shareFile(`每晚日记总结-${x.to}.md`, `# ${x.from} 至 ${x.to} 总结（${x.n} 篇）\n\n${x.text}`, 'text/markdown');
  },
  'delete-summary': async (el, id) => {
    if (!confirm('删除这份总结？')) return;
    await db.del('summaries', id);
    closeSheet();
  },
  'toggle-key': el => { const i = $('#s-key'); i.type = i.type === 'password' ? 'text' : 'password'; el.textContent = i.type === 'password' ? '显示' : '隐藏'; },
  'save-settings': async () => { await saveSettings(readSettingsForm()); toast('设置已保存'); },
  'test-key': () => testKey(),
  'save-mem': async () => { await setMemory($('#s-mem').value.trim()); toast('长期记忆已保存'); },
  'tidy-mem': () => runTidy(),
  'apply-tidy': async () => {
    const t = state.pendingTidy;
    if (!t) { closeSheet(); return; }
    await db.put('kv', { text: t.old, at: new Date().toISOString() }, 'memoryBackup');
    await setMemory(t.next);
    state.pendingTidy = null;
    closeSheet();
    toast('长期记忆已更新');
  },
  'restore-mem': async () => {
    const b = await db.get('kv', 'memoryBackup');
    if (!b) return;
    if (!confirm(`恢复到 ${b.at.slice(0, 10)} 整理之前的版本？现在的版本会和它互换。`)) return;
    const cur = await getMemory();
    await setMemory(b.text);
    await db.put('kv', { text: cur, at: new Date().toISOString() }, 'memoryBackup');
    render();
    toast('已恢复');
  },
  'export-json': () => exportJSON(),
  'export-md': () => exportMD(),
  import: () => $('#importfile').click(),
  'hide-install': () => { localStorage.setItem('hideInstall', '1'); render(); },
  'apply-update': () => {
    const w = state.reg?.waiting;
    if (!w) { location.reload(); return; }
    state.updating = true;
    w.postMessage('skipWaiting');
  },
  'check-update': async () => {
    if (!state.reg) { toast('现在没有离线缓存，刷新一下就是最新的'); return; }
    toast('正在检查…');
    try { await state.reg.update(); } catch (e) { toast('连不上更新服务器，稍后再试'); return; }
    setTimeout(() => { if (!state.reg.waiting && !state.reg.installing) toast('已经是最新版本'); }, 1500);
  },
};

document.addEventListener('click', async ev => {
  const el = ev.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const fn = ACT[el.dataset.act];
  if (!fn) return;
  try { await fn(el, el.dataset.id); } catch (e) { console.error(e); toast(toAppError(e).title); }
});
document.addEventListener('input', ev => {
  const t = ev.target;
  if (t.id === 'write') { localStorage.setItem('draft', t.value); updateCount(); }
  else if (t.id === 'hq') { state.historyQuery = t.value; renderHistoryList(); }
});
document.addEventListener('change', ev => {
  const t = ev.target;
  if (t.id === 's-model') $('#s-model-custom').style.display = t.value === '__custom' ? '' : 'none';
  else if (t.id === 'importfile' && t.files[0]) { importFile(t.files[0]); t.value = ''; }
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.tab === 'today' && !state.working && document.activeElement?.id !== 'write' && $('#sheet').hidden) render();
});
setInterval(() => {
  const el = $('#elapsed');
  if (el && state.working) el.textContent = Math.round((Date.now() - state.working.start) / 1000);
}, 1000);

async function render() {
  document.querySelectorAll('#tabbar button').forEach(b => b.classList.toggle('on', b.dataset.tab === state.tab));
  try {
    if (state.tab === 'today') await viewToday();
    else if (state.tab === 'history') await viewHistory();
    else if (state.tab === 'review') await viewReview();
    else await viewSettings();
  } catch (e) {
    console.error(e);
    view(errorNotice(toAppError(e)));
  }
}

(async function init() {
  setupSW();
  try { await openDB(); } catch (e) {
    view(errorNotice(new AppError('打不开本机存储', '如果开了“无痕浏览”，请关掉后再打开。', String(e))));
    return;
  }
  render();
  loadPrompts().catch(() => { /* 用到时再报错 */ });
})();
