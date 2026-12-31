// 飞书群看板 · 前端（无框架）。数据来自本机 server.mjs：/api/feed 首屏 + /api/events 推送。
import { connectAlerts } from "./alerts.js";

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// ---------- 本地偏好 ----------
const PREF_KEY = "feishu-board-prefs";
export const phoneLayout = matchMedia("(max-width: 760px), (max-width: 1000px) and (max-height: 540px)");
const P = Object.assign(
  { theme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light", widths: {}, coll: {}, keywords: ["抄底", "全仓"], lastRead: {}, filter: "all", sideTab: "all", radarTab: "all", notify: false, sideHidden: false, tickerMini: false },
  (() => { try { return JSON.parse(localStorage.getItem(PREF_KEY)) ?? {}; } catch { return {}; } })(),
);
const savePrefs = () => { try { localStorage.setItem(PREF_KEY, JSON.stringify(P)); } catch { /* 隐私模式 */ } };
// 手机默认使用浅色卡片，手动切换后独立记住选择。
const currentTheme = () => phoneLayout.matches ? (P.phoneTheme || "light") : P.theme;

// ---------- 运行时状态 ----------
let auth = {}, chats = [], board = [], status = { errors: {} }, radar = { tokens: [], texts: [] }, traders = [];
const desktopEnabled = () => status.pushEnabled !== false && P.notify;
const feed = {};          // chatId -> 消息（新→旧）
const flashIds = new Set();
let sel = null;           // 弹窗里的地址
let range = "24h";
let q = "", sideQ = "";
const loadedAt = Date.now();

// ---------- 小工具 ----------
const TINTS_L = [["#E4EEF9", "#1F4E8C"], ["#F6E6E0", "#8A3B1E"], ["#E3EFE0", "#2E6326"], ["#EEE6F6", "#5A2F86"], ["#DFF1F0", "#1D5E5B"], ["#F5EFD6", "#6B5410"]];
const TINTS_D = [["#1A2838", "#8EB8EC"], ["#33201A", "#EDA58A"], ["#1C2A1A", "#9AD38D"], ["#2A2036", "#C3A2EC"], ["#13292A", "#7DD3D0"], ["#2E2A16", "#E3CF7A"]];
function tint(id) {
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const [bg, fg] = (currentTheme() === "dark" ? TINTS_D : TINTS_L)[h % 6];
  return `background:${bg};color:${fg}`;
}
const initial = (s) => (Array.from(String(s || "?").replace(/^[\s【\[（(]+/, ""))[0] || "?").toUpperCase();
const chatName = (id) => chats.find((c) => c.id === id)?.name ?? "（未知群）";
function groupInitial(name) {
  const n = String(name).replace(/^[一-龥]{1,4}[-－—–]/, "");
  return /^[A-Za-z0-9]{2}/.test(n) ? n.slice(0, 2) : initial(n);
}
function fmtTime(ms) {
  const d = new Date(ms), now = new Date();
  const p = (n) => String(n).padStart(2, "0");
  if (d.toDateString() === now.toDateString()) return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function fmtUsd(n) {
  if (n == null || !isFinite(n)) return "—";
  const a = Math.abs(n);
  if (a >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `$${(n / 1e3).toFixed(a >= 1e5 ? 0 : 1)}K`;
  if (a >= 1) return `$${n.toFixed(2)}`;
  return `$${n.toPrecision(3)}`;
}
function fmtChg(x) {
  if (x == null || !isFinite(x)) return { text: "—", cls: "flat" };
  const cls = x > 0.001 ? "up" : x < -0.001 ? "down" : "flat";
  if (x >= 9) return { text: `${(x + 1).toFixed(1)}x`, cls };
  return { text: `${x >= 0 ? "+" : ""}${Math.round(x * 100)}%`, cls };
}
const shortAddr = (a) => (a.length > 20 ? `${a.slice(0, 10)}…${a.slice(-4)}` : a);
function toast(t) {
  const el = $("#toast");
  el.textContent = t;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.hidden = true; }, 1600);
}
async function copy(text) {
  try {
    // 通过 Tailscale 的 HTTP 地址打开时，Safari 可能不提供 Clipboard API。
    if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else {
      const field = document.createElement("textarea");
      field.value = text;
      field.readOnly = true;
      field.style.cssText = "position:fixed;inset:0;opacity:0;font-size:16px";
      document.body.append(field);
      try {
        field.select();
        field.setSelectionRange(0, text.length);
        if (!document.execCommand("copy")) throw Error();
      } finally { field.remove(); }
    }
    toast("已复制地址");
  } catch { window.prompt("长按复制地址", text); }
}
async function api(path, opts) {
  const r = await fetch(path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

const EVM = /\b0x[a-fA-F0-9]{40}\b/g;
const SOL = /(?<![A-Za-z0-9])[1-9A-HJ-NP-Za-km-z]{32,44}(?![A-Za-z0-9])/g;
function addrsIn(text) {
  const out = new Set();
  for (const m of text.matchAll(EVM)) out.add(m[0].toLowerCase());
  for (const m of text.matchAll(SOL)) if (/\d/.test(m[0]) && /[a-z]/.test(m[0]) && /[A-Z]/.test(m[0])) out.add(m[0]);
  return [...out];
}
const tokenMap = () => new Map(radar.tokens.map((t) => [t.addr, t]));

const kwRe = () => (P.keywords.length ? new RegExp(`(${P.keywords.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi") : null);
const hasKw = (m) => P.keywords.some((k) => m.text.toLowerCase().includes(k.toLowerCase()));
function highlight(text) {
  const re = kwRe();
  const parts = re ? text.split(re) : [text];
  return parts.map((part, i) => {
    if (re && i % 2 === 1) return `<mark>${esc(part)}</mark>`;
    return esc(part).replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${u.length > 48 ? u.slice(0, 46) + "…" : u}</a>`);
  }).join("");
}

/** 多行正文：逐行渲染；「💬 xxx」当小标题，「群主动态：」这类行首标签加粗 */
function formatText(text) {
  return text.split("\n").map((line) => {
    if (!line.trim()) return '<span class="ln gap"></span>';
    const sec = /^\s*💬\s*(.+)$/.exec(line);
    if (sec) return `<span class="ln sec">${highlight(sec[1])}</span>`;
    const lbl = /^([一-龥]{2,6})[：:]\s*/.exec(line);
    if (lbl && line.length > lbl[0].length) return `<span class="ln"><b class="lbl">${esc(lbl[1])}：</b>${highlight(line.slice(lbl[0].length))}</span>`;
    return `<span class="ln">${highlight(line)}</span>`;
  }).join("");
}

const isFresh =(m) => m.ts > (P.lastRead[m.chatId] ?? loadedAt);
const freshCount = (id) => (feed[id] ?? []).filter(isFresh).length;
const FILTERS = [
  ["all", "全部", () => true],
  ["fresh", "新消息", isFresh],
  ["kw", "命中关键词", hasKw],
  ["addr", "含地址", (m) => addrsIn(m.text).length > 0],
  ["img", "图片", (m) => m.images.length > 0],
  ["mention", "@我", (m) => m.mention],
  ["bot", "机器人", (m) => m.bot],
];
function matchesQuery(m) {
  if (!q) return true;
  const s = q.toLowerCase();
  return m.text.toLowerCase().includes(s) || m.sender.toLowerCase().includes(s);
}

const ICON = {
  left: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>',
  right: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>',
  fold: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 6l-6 6 6 6"/><path d="M19 4v16"/></svg>',
  x: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  copy: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/></svg>',
  grip: '<svg class="grip" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>',
  sun: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
  moon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>',
  radar: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><path d="M12 12l6-6"/></svg>',
  ext: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17L17 7M9 7h8v8"/></svg>',
};

// ---------- 渲染：主题 / 顶栏 ----------
function applyTheme() {
  const theme = currentTheme();
  document.documentElement.dataset.theme = theme;
  $("#themeBtn").innerHTML = theme === "dark" ? ICON.sun : ICON.moon;
}

function renderTop() {
  const n = board.reduce((s, id) => s + freshCount(id), 0);
  const c = $("#newCount");
  c.textContent = n;
  c.classList.toggle("hot", n > 0);
  $("#newBtn").disabled = !n;
  $("#newBtn").setAttribute("aria-label", `${n} 条新消息，全部标为已读`);
  $("#phoneNewCount").hidden = !n;
  $("#phoneNewCount").textContent = n > 99 ? "99+" : n;
  $("#phoneFilter").setAttribute("aria-label", n ? `筛选与关键词，${n} 条新消息` : "筛选与关键词");
  document.title = n ? `(${n}) 飞书群看板` : "飞书群看板";
  const nb = $("#notifyBtn");
  nb.disabled = status.pushEnabled === false;
  nb.setAttribute("aria-pressed", String(desktopEnabled()));
  nb.textContent = nb.disabled ? "桌面提醒已停用" : P.notify ? "桌面提醒：开" : "桌面提醒：关";
  const pill = $("#statusPill"), r = status.round ?? {};
  const bad = !auth.loggedIn || r.error;
  pill.classList.toggle("bad", !!bad);
  $("#statusText").textContent = !auth.loggedIn ? "未授权" : r.error ? "同步出错" : r.n ? `已连接 · ${(r.ms / 1000).toFixed(1)}s` : "同步中…";
  pill.title = r.error ?? "";
}

function renderFilters() {
  const all = board.flatMap((id) => feed[id] ?? []);
  $("#phoneFilter").classList.toggle("filtered", P.filter !== "all");
  $("#filters").innerHTML = FILTERS.map(([id, label, fn]) =>
    `<button type="button" class="chip" data-act="filter" data-id="${id}" aria-pressed="${P.filter === id}">${label}<span>${all.filter(fn).length}</span></button>`).join("");
  $("#keywords").innerHTML = P.keywords.map((k, i) =>
    `<span class="kw">${esc(k)}<button type="button" data-act="kw-del" data-i="${i}" aria-label="删除关键词 ${esc(k)}">${ICON.x.replace(/15/g, "11")}</button></span>`).join("");
}

// ---------- 侧栏 ----------
function folderOf(name) {
  if (/禁言|喊单|发言/.test(name)) return "禁言 / 喊单";
  if (/简报|信息/.test(name)) return "信息简报";
  const m = /^(.{1,8}?)[-－—–]/.exec(name);
  if (m && chats.filter((c) => c.name.startsWith(m[1])).length >= 2) return `${m[1]}系`;
  return "其他群";
}
function renderSide() {
  $("#sideTabs").innerHTML = [["all", "全部"], ["board", "已上板"], ["err", "异常"]].map(([id, l]) =>
    `<button type="button" data-act="side-tab" data-id="${id}" aria-pressed="${P.sideTab === id}">${l}</button>`).join("");
  const groups = new Map();
  for (const c of chats) {
    if (sideQ && !c.name.toLowerCase().includes(sideQ.toLowerCase())) continue;
    const on = board.includes(c.id);
    if (P.sideTab === "board" && !on) continue;
    if (P.sideTab === "err" && !status.errors?.[c.id]) continue;
    const f = on ? "看板上" : folderOf(c.name);
    if (!groups.has(f)) groups.set(f, []);
    groups.get(f).push(c);
  }
  const order = ["看板上", ...[...groups.keys()].filter((k) => k !== "看板上" && k !== "其他群").sort(), "其他群"];
  const html = order.filter((k) => groups.has(k)).map((f) => {
    let list = groups.get(f);
    if (f === "看板上") list = list.slice().sort((a, b) => board.indexOf(a.id) - board.indexOf(b.id));
    return `<div><div class="folder-head"><span>${esc(f)}</span><span class="mono">${list.length}</span></div>${list.map((c) => {
      const on = board.includes(c.id), err = status.errors?.[c.id], n = on ? freshCount(c.id) : 0;
      const mode = err ? "读取失败" : on ? `在看板第 ${board.indexOf(c.id) + 1} 列` : "只抽地址";
      return `<label class="g-row${on ? " on" : ""}" title="${esc(err ?? c.name)}">
        <input type="checkbox" data-act="toggle" data-id="${esc(c.id)}" ${on ? "checked" : ""} aria-label="把 ${esc(c.name)} 放到看板上">
        <span class="g-av" style="${tint(c.id)}">${esc(groupInitial(c.name))}</span>
        <span class="g-text"><span class="g-name">${esc(c.name)}</span><span class="g-mode${err ? " err" : ""}">${mode}</span></span>
        ${n ? `<span class="badge">${n > 99 ? "99+" : n}</span>` : ""}
      </label>`;
    }).join("")}</div>`;
  }).join("");
  $("#sideList").innerHTML = html || `<p class="empty">${chats.length ? "没有匹配的群" : auth.loggedIn ? "正在读取群列表…" : "授权飞书后显示你的群"}</p>`;
  $("#brandSub").textContent = `用户身份 · 只读 · ${chats.length} 个群`;
  $("#sideFoot").innerHTML = auth.loggedIn ? `<span>已登录：${esc(auth.user ?? "")}</span><button type="button" data-act="refresh-chats">刷新群列表</button>` : "";
}

// ---------- 雷达 ----------
function renderRadar() {
  const el = $("#radar");
  const prevScroll = el.querySelector(".col-list")?.scrollTop ?? 0;
  const tm = radar.tokens;
  const items = [];
  if (P.radarTab !== "text") for (const t of tm) items.push(radarToken(t));
  if (P.radarTab !== "addr") for (const t of radar.texts) items.push(radarText(t));
  el.innerHTML = `<div class="radar-head">
      <div class="radar-title"><div class="radar-ico">${ICON.radar}</div>
        <div class="col-name"><h2>地址雷达<span class="fixed">固定</span></h2><span class="muted small">全部 ${chats.length} 个群的地址与跨群重复</span></div></div>
      <div class="seg">${[["all", "全部"], ["addr", "地址"], ["text", "文字"]].map(([id, l]) => `<button type="button" data-act="radar-tab" data-id="${id}" aria-pressed="${P.radarTab === id}">${l}</button>`).join("")}</div>
    </div>
    <div class="col-list">${items.join("") || `<p class="empty">还没发现代币地址。<br>看板上和后台扫描的群里一出现合约地址，就会出现在这里。</p>`}</div>`;
  el.querySelector(".col-list").scrollTop = prevScroll;
}
function tokIco(t, cls = "tok-ico") {
  return `<span class="${cls}">${t.image ? `<img src="${esc(t.image)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : esc(initial(t.symbol))}</span>`;
}
function radarToken(t) {
  const c = fmtChg(t.chg);
  return `<article class="r-card${sel === t.addr ? " sel" : ""}">
    <div class="r-top">${tokIco(t)}
      <div class="tok-name"><div><span class="sym" style="font-size:17px">$${esc(t.symbol)}</span><span class="chain">${esc(t.chainId)}</span></div><span class="muted small">首喊后</span></div>
      <span class="chg ${c.cls}">${c.text}</span></div>
    <div class="stats"><div class="stat"><span>市值</span><span>${fmtUsd(t.mcap)}</span></div><div class="stat"><span>流动性</span><span>${fmtUsd(t.liq)}</span></div><div class="stat"><span>喊单</span><span>${t.calls} 次</span></div></div>
    <div class="tok-addr" style="border:1px solid var(--line)"><code>${esc(shortAddr(t.addr))}</code>
      <button type="button" class="mini" data-act="copy" data-addr="${esc(t.addr)}" aria-label="复制地址" style="color:var(--sub)">${ICON.copy}</button>
      <button type="button" class="mini solid" data-act="detail" data-addr="${esc(t.addr)}">详情</button></div>
    <div class="r-foot">${t.chats.slice(0, 6).map((g) => `<span class="gdot" style="${tint(g.id)}" title="${esc(g.name)}">${esc(initial(groupInitial(g.name)))}</span>`).join("")}
      <span class="n">${t.chats.length} 个群</span><span class="t">首次 ${fmtTime(t.firstTs)}</span></div>
  </article>`;
}
function radarText(t) {
  return `<article class="r-card"><span class="same">同一句话 · ${t.count} 次</span><p class="text">“${highlight(t.text)}”</p>
    <div class="r-foot">${t.chats.slice(0, 6).map((g) => `<span class="gdot" style="${tint(g.id)}" title="${esc(g.name)}">${esc(initial(groupInitial(g.name)))}</span>`).join("")}
      <span class="n">${t.chats.length} 个群</span><span class="t">首次 ${fmtTime(t.firstTs)}</span></div></article>`;
}

// ---------- 群列 ----------
function msgHtml(m, tmap) {
  const fresh = isFresh(m), hit = hasKw(m);
  const addrs = addrsIn(m.text);
  const tokens = addrs.map((a) => {
    const t = tmap.get(a);
    if (!t) return `<div class="addr-plain"><code>${esc(shortAddr(a))}</code><button type="button" class="mini" data-act="copy" data-addr="${esc(a)}" aria-label="复制地址">${ICON.copy}</button></div>`;
    const c = fmtChg(t.chg);
    return `<div class="tok${sel === a ? " sel" : ""}">
      <div class="tok-row">${tokIco(t)}
        <div class="tok-name"><div><span class="sym">$${esc(t.symbol)}</span><span class="chain">${esc(t.chainId)}</span></div><span class="tok-sub">市值 ${fmtUsd(t.mcap)} · 池 ${fmtUsd(t.liq)}</span></div>
        <span class="chg ${c.cls}">${c.text}</span></div>
      <div class="tok-addr"><code>${esc(shortAddr(a))}</code>
        <button type="button" class="mini" data-act="copy" data-addr="${esc(a)}" aria-label="复制地址">${ICON.copy}</button>
        <button type="button" class="mini solid" data-act="detail" data-addr="${esc(a)}">详情</button></div>
      <span class="tok-calls">${t.chats.length} 个群 · ${t.calls} 次喊单</span></div>`;
  }).join("");
  const imgs = m.images.length ? `<div class="imgs">${m.images.map((k) => {
    const src = `/api/image?msg=${encodeURIComponent(m.id)}&key=${encodeURIComponent(k)}`;
    return `<button type="button" class="img" data-act="img" data-src="${esc(src)}" aria-label="放大图片"><img src="${esc(src)}" alt="" loading="lazy"></button>`;
  }).join("")}</div>` : "";
  const showText = m.text && !(m.images.length && m.text === "[图片]");
  return `<article class="msg${fresh ? " fresh" : ""}${hit ? " hit" : ""}${m.mention ? " mention" : ""}${flashIds.has(m.id) ? " flash" : ""}">
    <div class="msg-head"><span class="ava">${esc(initial(m.sender))}</span><span class="who">${esc(m.sender)}</span>
      ${m.bot ? '<span class="tag">机器人</span>' : ""}${m.mention ? '<span class="tag at">@我</span>' : ""}${fresh ? '<span class="tag new">新</span>' : ""}
      <time>${fmtTime(m.ts)}</time></div>
    ${showText ? `<p class="text">${formatText(m.text)}</p>` : ""}
    ${m.quote ? `<div class="quote">回复 ${esc(m.quote)}</div>` : ""}
    ${tokens}${imgs}
  </article>`;
}

// ---------- 全部群搜索 ----------
// 输入时只过滤看板上已加载的消息；回车才去飞书搜所有群（含没上板的和历史消息）
let found = null; // { q, items, next }
async function openSearch(more) {
  const query = more ? found?.q : $("#q").value.trim();
  if (!query) return;
  sel = null;
  const box = $("#modal");
  box.hidden = false;
  if (!more) {
    found = { q: query, items: [], next: "" };
    box.innerHTML = `<button type="button" class="scrim" data-act="close-modal" aria-label="关闭搜索结果"></button><div class="dialog found" role="dialog" aria-modal="true"><div class="loading">正在搜索全部群…</div></div>`;
  }
  const mine = found;
  // 等结果的时候弹窗可能已经关了，或换成了别的内容
  const stale = () => found !== mine || !box.querySelector(".dialog.found");
  try {
    const d = await api(`/api/search?${new URLSearchParams({ q: mine.q, page: more ? mine.next : "" })}`);
    if (stale()) return;
    mine.items.push(...d.items);
    mine.next = d.next;
    const top = box.querySelector(".found-list")?.scrollTop ?? 0;
    box.querySelector(".dialog").outerHTML = searchHtml(mine);
    if (more) box.querySelector(".dialog").style.animation = "none"; // 翻页时别重播弹出动画
    box.querySelector(".found-list").scrollTop = top;
    if (!more) box.querySelector(".d-close").focus();
  } catch (e) {
    if (stale()) return;
    if (more) { box.querySelector('[data-act="search-more"]').disabled = false; toast(`搜索失败：${e.message}`); }
    else box.querySelector(".dialog").innerHTML = `<div class="loading">搜索失败：${esc(e.message)}</div>`;
  }
}

// 长消息（比如群总结）只截出关键词附近的一段，并标出关键词
function snippet(text, query) {
  const flat = text.replace(/\s+/g, " ").trim();
  const from = Math.max(0, flat.toLowerCase().indexOf(query.toLowerCase()) - 60);
  const re = new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "gi");
  const body = flat.slice(from, from + 180).split(re).map((s, i) => (i % 2 ? `<mark>${esc(s)}</mark>` : esc(s))).join("");
  return `${from ? "…" : ""}${body}${from + 180 < flat.length ? "…" : ""}`;
}

// 点搜索结果：看这条消息在群里的前后文
async function openContext(i) {
  const mine = found, hit = mine.items[i], box = $("#modal");
  mine.top = box.querySelector(".found-list").scrollTop;
  box.querySelector(".dialog").outerHTML = `<div class="dialog ctx" role="dialog" aria-modal="true"><div class="loading">正在读取前后消息…</div></div>`;
  const view = box.querySelector(".dialog");
  const head = `<div class="found-head"><button type="button" class="btn" data-act="found-back">返回结果</button><h2>${esc(hit.chatName)}</h2>
    <button type="button" class="d-close" data-act="close-modal" aria-label="关闭">${ICON.x}</button></div>`;
  try {
    const d = await api(`/api/context?${new URLSearchParams({ chat: hit.chatId, ts: hit.ts })}`);
    if (!view.isConnected) return; // 等的时候弹窗已经关了或换了内容
    const items = d.items.some((m) => m.id === hit.id) ? d.items : [...d.items, hit].sort((a, b) => b.ts - a.ts);
    const tm = tokenMap();
    view.style.animation = "none";
    view.innerHTML = `${head}<div class="found-list">${items.map((m) => (m.id === hit.id ? `<div class="ctx-hit">${msgHtml(m, tm)}</div>` : msgHtml(m, tm))).join("")}</div>`;
    view.querySelector(".ctx-hit").scrollIntoView({ block: "center" });
  } catch (e) {
    if (view.isConnected) view.innerHTML = `${head}<div class="loading">读取失败：${esc(e.message)}</div>`;
  }
}

function backToResults() {
  const box = $("#modal");
  box.querySelector(".dialog").outerHTML = searchHtml(found);
  box.querySelector(".dialog").style.animation = "none";
  box.querySelector(".found-list").scrollTop = found.top ?? 0;
}

function searchHtml({ q: query, items, next }) {
  const list = items.map((m, i) => `<button type="button" class="found-item" data-act="found-open" data-i="${i}" title="看这条消息的前后文">
    <span class="found-meta"><b>${esc(m.chatName)}</b><span>${esc(m.sender)}</span><time>${fmtTime(m.ts)}</time></span>
    <span class="found-text">${m.text ? snippet(m.text, query) : "[图片]"}</span></button>`).join("");
  return `<div class="dialog found" role="dialog" aria-modal="true" aria-label="全部群搜索结果">
    <div class="found-head"><h2>全部群里的“${esc(query)}”</h2><span class="muted small">${items.length ? `${items.length} 条` : ""}</span>
      <button type="button" class="d-close" data-act="close-modal" aria-label="关闭搜索结果">${ICON.x}</button></div>
    <div class="found-list">${list || `<div class="loading">没有搜到</div>`}
      ${next ? `<button type="button" class="btn" data-act="search-more">加载更多</button>` : ""}</div>
  </div>`;
}

function bars(list) {
  const now = Date.now(), bins = new Array(20).fill(0);
  for (const m of list) {
    const k = Math.floor((now - m.ts) / 90_000);
    if (k >= 0 && k < 20) bins[19 - k]++;
  }
  const peak = Math.max(1, ...bins);
  const rate = (bins.reduce((a, b) => a + b, 0) / 30).toFixed(1);
  return { html: bins.map((v, i) => `<span class="${i >= 17 ? "hot" : ""}" style="height:${Math.max(3, Math.round((v / peak) * 18))}px"></span>`).join(""), rate };
}

function colHtml(id, idx, tmap) {
  const name = chatName(id);
  const all = feed[id] ?? [];
  const fn = FILTERS.find((f) => f[0] === P.filter)?.[2] ?? (() => true);
  const list = all.filter((m) => fn(m) && matchesQuery(m));
  const n = freshCount(id);
  const err = status.errors?.[id];
  if (!phoneLayout.matches && P.coll[id]) {
    return `<button type="button" class="strip" data-act="expand" data-id="${esc(id)}" aria-label="展开 ${esc(name)}">
      <span class="col-av" style="${tint(id)};width:32px;height:32px;font-size:13px">${esc(groupInitial(name))}</span>
      ${n ? `<span class="count">${n}</span>` : ""}<span class="vname">${esc(name)}</span>
      <span style="margin-top:auto;color:var(--muted)">${ICON.right}</span></button>`;
  }
  const b = bars(all);
  let lastFresh = -1;
  list.forEach((m, i) => { if (isFresh(m)) lastFresh = i; });
  const body = list.map((m, i) => msgHtml(m, tmap) + (i === lastFresh && i < list.length - 1 ? `<div class="divider" style="display:flex;align-items:center;gap:8px;font-size:11px;font-weight:600;color:var(--green)"><span style="flex:1;height:1px;background:var(--green)"></span>以上为新消息<span style="flex:1;height:1px;background:var(--green)"></span></div>` : "")).join("");
  return `<div class="col-head" draggable="${!phoneLayout.matches}" data-drag="${esc(id)}">
      <div class="col-title">${ICON.grip}<div class="col-av" style="${tint(id)}">${esc(groupInitial(name))}</div>
        <div class="col-name"><h2><span class="idx">${String(idx + 1).padStart(2, "0")}</span>${esc(name)}</h2>
          <div class="col-sync${err ? " err" : ""}" title="${esc(err ?? "")}"><span class="dot"></span><span>${err ? esc(err.slice(0, 40)) : `${all.length} 条 · ${b.rate} 条/分`}</span></div></div>
        <span class="col-w">${P.widths[id] ?? 300}px</span></div>
      <div class="bars" aria-hidden="true">${b.html}</div>
      <div class="col-actions">
        ${n ? `<button type="button" class="read-btn" data-act="read" data-id="${esc(id)}">${n} 条新 · 标为已读</button>` : `<span class="muted small">已读完</span>`}
        <div class="tools">
          <button type="button" data-act="left" data-id="${esc(id)}" aria-label="左移">${ICON.left}</button>
          <button type="button" data-act="right" data-id="${esc(id)}" aria-label="右移">${ICON.right}</button>
          <button type="button" data-act="collapse" data-id="${esc(id)}" aria-label="折叠">${ICON.fold}</button>
          <button type="button" data-act="toggle-off" data-id="${esc(id)}" aria-label="从看板移除">${ICON.x}</button>
        </div></div>
    </div>
    <div class="col-list">${body || `<p class="empty">${all.length ? "没有符合筛选的消息" : err ? "读取失败，稍后自动重试" : "正在读取消息…"}</p>`}</div>
    <button type="button" class="resize" data-resize="${esc(id)}" aria-label="拖动调整列宽，或用左右方向键"><span></span></button>`;
}

function renderColumn(id) {
  const boardEl = $("#board");
  let el = boardEl.querySelector(`.col[data-id="${CSS.escape(id)}"]`);
  if (!el) {
    el = document.createElement("section");
    el.className = "col";
    el.dataset.id = id;
    boardEl.appendChild(el);
  }
  const listEl = el.querySelector(".col-list");
  const top = listEl?.scrollTop ?? 0, h = listEl?.scrollHeight ?? 0;
  el.classList.toggle("collapsed", !phoneLayout.matches && !!P.coll[id]);
  el.style.flexBasis = P.coll[id] ? "" : `${P.widths[id] ?? 300}px`;
  el.setAttribute("aria-label", chatName(id));
  el.innerHTML = colHtml(id, board.indexOf(id), tokenMap());
  const nl = el.querySelector(".col-list");
  if (nl && top > 0) nl.scrollTop = top + (nl.scrollHeight - h); // 新消息插在顶部时保持阅读位置
}

function renderBoard() {
  const boardEl = $("#board");
  for (const el of [...boardEl.querySelectorAll(".col[data-id]")]) if (!board.includes(el.dataset.id)) el.remove();
  for (const id of board) renderColumn(id);
  // 保持未换位的列不动，避免同步消息时打断阅读。
  let prev = $("#radar");
  for (const id of board) {
    const col = boardEl.querySelector(`.col[data-id="${CSS.escape(id)}"]`);
    if (col !== prev.nextElementSibling) prev.after(col);
    prev = col;
  }
  let empty = $("#boardEmpty");
  if (!board.length) {
    if (!empty) {
      empty = document.createElement("div");
      empty.id = "boardEmpty";
      empty.className = "col";
      empty.style.cssText = "border-style:dashed;display:grid;place-items:center;padding:24px;text-align:center;color:var(--muted)";
      boardEl.appendChild(empty);
    }
    empty.textContent = phoneLayout.matches ? "点左上角的群列表，勾选想看的群" : "在左侧勾选想盯的群，放到看板上";
  } else empty?.remove();
}

let pending = new Set();
function schedule(...parts) {
  for (const p of parts) pending.add(p);
  if (schedule.raf) return;
  schedule.raf = requestAnimationFrame(() => {
    schedule.raf = 0;
    const p = pending;
    pending = new Set();
    if (p.has("board")) renderBoard();
    else for (const x of p) if (x.startsWith("col:")) renderColumn(x.slice(4));
    if (p.has("radar")) renderRadar();
    if (p.has("side")) renderSide();
    renderFilters();
    renderTop();
    renderGroupNav();
  });
}

// ---------- 看板操作 ----------
async function setBoard(next) {
  board = next;
  schedule("board", "side");
  try {
    await api("/api/board", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ board }) });
    const f = await api("/api/feed");
    for (const [id, list] of Object.entries(f.chats)) feed[id] = list;
    schedule("board");
  } catch (e) { toast(`保存失败：${e.message}`); }
}
function markRead(id) {
  const latest = (feed[id] ?? [])[0]?.ts ?? Date.now();
  P.lastRead[id] = Math.max(latest, P.lastRead[id] ?? 0);
  savePrefs();
}

// ---------- 详情弹窗 ----------
async function openDetail(addr) {
  sel = addr;
  schedule("board", "radar");
  const box = $("#modal");
  box.hidden = false;
  box.innerHTML = `<button type="button" class="scrim" data-act="close-modal" aria-label="关闭详情"></button><div class="dialog" role="dialog" aria-modal="true"><div class="loading">正在读取行情…</div></div>`;
  try {
    const d = await api(`/api/token/${encodeURIComponent(addr)}?range=${range}`);
    if (sel !== addr) return;
    box.querySelector(".dialog").outerHTML = detailHtml(d);
    box.querySelector(".d-close")?.focus();
  } catch (e) {
    box.querySelector(".dialog").innerHTML = `<div class="loading">读取失败：${esc(e.message)}</div>`;
  }
}
function closeDetail() {
  sel = null;
  $("#modal").hidden = true;
  $("#modal").innerHTML = "";
  schedule("board", "radar");
}
function chartSvg(d) {
  const ser = d.series ?? [];
  if (ser.length < 2) return `<div class="loading" style="padding:48px 0">暂无 K 线数据</div>`;
  const vals = ser.map((x) => x.c);
  if (d.firstPrice) vals.push(d.firstPrice);
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const t0 = ser[0].t, t1 = ser.at(-1).t;
  const X = (t) => 4 + ((t - t0) / Math.max(1, t1 - t0)) * 312;
  const Y = (v) => 138 - ((v - lo) / Math.max(hi - lo, hi * 1e-9)) * 118;
  const pts = ser.map((x) => `${X(x.t).toFixed(1)},${Y(x.c).toFixed(1)}`).join(" ");
  const color = d.chg == null ? (ser.at(-1).c >= ser[0].c ? "var(--green)" : "var(--red)") : d.chg >= 0 ? "var(--green)" : "var(--red)";
  const ft = d.firstTs ? d.firstTs / 1000 : null;
  const inRange = ft && ft >= t0 && ft <= t1;
  const call = inRange
    ? `<line x1="${X(ft)}" y1="12" x2="${X(ft)}" y2="140" stroke="var(--amber)" stroke-width="1.5" stroke-dasharray="4 4"/>
       ${d.firstPrice ? `<circle cx="${X(ft)}" cy="${Y(d.firstPrice)}" r="5" fill="var(--card)" stroke="var(--amber)" stroke-width="2"/>` : ""}
       <text x="${Math.min(296, Math.max(0, X(ft) - 10))}" y="9" font-size="9" font-weight="700" fill="var(--amber)">首喊</text>` : "";
  const base = d.firstPrice ? `<line x1="0" y1="${Y(d.firstPrice)}" x2="320" y2="${Y(d.firstPrice)}" stroke="var(--amber)" stroke-width="1" stroke-dasharray="2 4"/>` : "";
  const lx = X(t1), ly = Y(ser.at(-1).c);
  return `<svg viewBox="0 0 320 150" role="img" aria-label="价格走势，虚线为首次喊单">
    <line x1="0" y1="30" x2="320" y2="30" stroke="var(--line)"/><line x1="0" y1="70" x2="320" y2="70" stroke="var(--line)"/><line x1="0" y1="110" x2="320" y2="110" stroke="var(--line)"/>
    ${base}${call}
    <polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${lx}" cy="${ly}" r="7" fill="${color}" opacity=".2"/><circle cx="${lx}" cy="${ly}" r="3.5" fill="${color}"/>
  </svg>`;
}
function detailHtml(d) {
  const c = fmtChg(d.chg);
  const ft = d.firstTs ? d.firstTs / 1000 : 0;
  const rangeNote = !d.firstTs ? "" : (d.series?.[0]?.t ?? Infinity) > ft ? "首喊在此范围之前" : "虚线 = 首次喊单价位";
  return `<div class="dialog" role="dialog" aria-modal="true" aria-label="$${esc(d.symbol)} 地址详情">
    <div class="d-head">
      <span class="d-ico">${d.image ? `<img src="${esc(d.image)}" alt="" referrerpolicy="no-referrer">` : esc(initial(d.symbol))}</span>
      <div class="d-title">
        <div class="row"><h2>$${esc(d.symbol)}</h2><span class="d-tag chain">${esc(d.chainId)}</span><span class="d-tag">${d.calls} 次喊单</span>${d.name ? `<span class="muted small">${esc(d.name)}</span>` : ""}</div>
        <div class="row" style="flex-wrap:nowrap"><code>${esc(d.addr)}</code><button type="button" class="mini" data-act="copy" data-addr="${esc(d.addr)}" aria-label="复制地址" style="background:var(--card)">${ICON.copy}</button></div>
      </div>
      <div class="d-chg"><span>首喊后</span><span class="chg ${c.cls}">${c.text}</span></div>
      <button type="button" class="d-close" data-act="close-modal" aria-label="关闭详情">${ICON.x}</button>
    </div>
    <div class="d-body">
      <div class="d-left">
        <div class="d-range"><div class="seg">${[["1h", "1 小时"], ["6h", "6 小时"], ["24h", "24 小时"], ["7d", "7 天"]].map(([id, l]) => `<button type="button" data-act="range" data-id="${id}" aria-pressed="${range === id}">${l}</button>`).join("")}</div>
          <span class="muted small">${d.firstTs ? `首喊 ${fmtTime(d.firstTs)}` : ""}${d.firstPrice ? ` · 当时 ${fmtUsd(d.firstPrice)}` : ""}</span></div>
        <div class="chart">${chartSvg(d)}<div class="chart-foot"><span>现价 ${fmtUsd(d.priceUsd)}</span><span>${rangeNote}</span></div></div>
        <div class="d-stats">
          <div class="d-stat"><span>市值</span><span>${fmtUsd(d.mcap)}</span></div>
          <div class="d-stat"><span>流动性</span><span>${fmtUsd(d.liq)}</span></div>
          <div class="d-stat"><span>24h 成交</span><span>${fmtUsd(d.vol24)}</span></div>
          <div class="d-stat"><span>24h 涨跌</span><span class="${fmtChg(d.chg24 == null ? null : d.chg24 / 100).cls}">${d.chg24 == null ? "—" : `${d.chg24 > 0 ? "+" : ""}${d.chg24}%`}</span></div>
        </div>
      </div>
      <div class="d-right">
        <div style="display:flex;flex-direction:column;gap:4px"><h3>喊单人</h3>
          ${(d.callers ?? []).map((m, i) => `<div class="caller${i === 0 ? " first" : ""}"><span class="g-av" style="${tint(m.chatId)}">${esc(initial(m.sender))}</span>
            <span class="g-text"><span>${esc(m.sender)}${i === 0 ? '<span class="first-tag">首喊</span>' : ""}</span><span>${esc(m.chatName)} · ${fmtTime(m.ts)}</span></span></div>`).join("") || `<p class="muted small">本次运行还没记录到喊单</p>`}
        </div>
        <div style="display:flex;flex-direction:column;gap:8px"><h3>各群原消息</h3>
          ${(d.sources ?? []).map((m) => `<div class="source"><div class="meta"><span class="gdot" style="${tint(m.chatId)}">${esc(initial(groupInitial(m.chatName)))}</span><span>${esc(m.chatName)}</span><time>${fmtTime(m.ts)}</time></div>
            <p><span class="muted">${esc(m.sender)}：</span>${highlight(m.text)}</p></div>`).join("")}
        </div>
      </div>
    </div>
    <div class="d-foot"><span class="note">行情来自 DexScreener / GeckoTerminal</span>
      <button type="button" class="btn" data-act="copy" data-addr="${esc(d.addr)}">复制地址</button>
      <a class="btn primary" href="${esc(d.url)}" target="_blank" rel="noopener noreferrer">打开 DexScreener ${ICON.ext}</a></div>
  </div>`;
}

// ---------- 实盘播报条 ----------
const fmtNum = (n, d = 2) => (n == null || !isFinite(n) ? "—" : n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
// 价格：不到 1 的按 5 位有效数字显示，免得小币种变成 0.00
const fmtPrice = (n) => (n && Math.abs(n) < 1 ? n.toLocaleString("en-US", { maximumSignificantDigits: 5 }) : fmtNum(n));
const fmtSigned = (n, d = 2) => (n == null || !isFinite(n) ? "—" : `${n > 0 ? "+" : ""}${fmtNum(n, d)}`);
const pnlCls = (n) => (n > 0 ? "gain" : n < 0 ? "loss" : "");
function fmtDur(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m} 分`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} 小时 ${m % 60} 分`;
  return `${Math.floor(h / 24)} 天 ${h % 24} 小时`;
}
const sideTag = (p) => `<span class="tk-side ${p.long ? "long" : "short"}">${p.long ? "多" : "空"}${p.lev ? ` ${p.lev}x` : ""}</span>`;
// 保本价：剩余仓位涨/跌到这里，连同减仓已实现的盈亏一起刚好不赚不亏（未计手续费、资金费）
const breakEven = (p) => (p.realized && p.qty && p.entry ? p.entry + ((p.long ? -1 : 1) * p.realized) / p.qty : null);
const liqDist = (p) => {
  const px = p.mark || p.price;
  return p.liq && px ? (Math.abs(px - p.liq) / px) * 100 : null;
};

const tickerFolded = () => phoneLayout.matches ? P.phoneTickerMini !== false : P.tickerMini;
function renderTicker() {
  const el = $("#ticker");
  el.hidden = !traders.length;
  if (!traders.length) return;
  const folded = tickerFolded();
  el.classList.toggle("tk-mini", folded);
  const fold = $("#tkFold");
  fold.setAttribute("aria-expanded", String(!folded));
  fold.setAttribute("aria-label", folded ? "展开滚动播报" : "收起滚动播报");

  $("#tkPins").innerHTML = traders.map((tr) => {
    const name = `<span class="tk-name" title="${tr.snapAt ? `最新快照 ${fmtTime(tr.snapAt)}` : ""}"><span class="dot"></span>${esc(tr.chatName || tr.name)}</span>`;
    const body = tr.positions.length
      ? tr.positions.map((p) => {
          const d = liqDist(p);
          return `<button type="button" class="tk-pos" data-act="trade" data-chat="${esc(tr.chatId)}" data-key="${esc(p.key)}" title="点开看这笔持仓">
            <b>${esc(p.coin)}</b>${sideTag(p)}<span class="tk-pnl ${pnlCls(p.float)}">${fmtSigned(p.float)}</span>
            <span class="tk-pct ${pnlCls(p.float)}">${p.floatPct == null ? "" : `${fmtSigned(p.floatPct)}%`}</span>
            ${breakEven(p) == null ? "" : `<span class="tk-mute" title="开仓均价 ${fmtPrice(p.entry)}，已实现 ${fmtSigned(p.realized)} USDT 摊到剩余 ${fmtNum(p.qty)} ${esc(p.unit)} 上">保本 ${fmtPrice(breakEven(p))}</span>`}
            ${d == null ? "" : `<span class="tk-mute">距强平 ${d.toFixed(d < 10 ? 1 : 0)}%</span>`}
            ${p.est ? `<span class="tk-live" title="按 ${esc(tr.liveSrc)} 标记价 ${fmtPrice(p.mark)} 实时计算，${fmtTime(tr.liveAt)} 更新；仓位来自群里 ${fmtTime(tr.snapAt)} 的播报"><span class="dot"></span>实时</span>` : ""}</button>`;
        }).join("")
      : `<span class="tk-flat"><b>空仓</b>${tr.flatSince ? `<span class="tk-mute">已 ${fmtDur(Date.now() - tr.flatSince)}</span>` : ""}</span>`;
    return `<div class="tk-pin">${name}${body}</div>`;
  }).join("");

  // 滚动部分只在开平仓记录变化时重建，免得每分钟的快照把动画打断
  const evs = traders.flatMap((tr) => tr.events.map((e) => ({ ...e, chatId: tr.chatId, who: tr.name }))).sort((a, b) => b.at - a.at).slice(0, 12);
  const sig = `${folded}|${evs.map((e) => e.id).join(",")}`;
  if (renderTicker.sig === sig) return;
  renderTicker.sig = sig;
  if (!evs.length) { $("#tkBox").innerHTML = `<span class="tk-empty">还没有开平仓记录，正在往回翻群消息…</span>`; return; }
  const many = traders.length > 1;
  const item = (e) => {
    const close = /平/.test(e.action);
    const lev = /杠杆\s*(\d+x)\s*[-→~至]\s*(\d+x)/i.exec(e.action);
    const reduce = !close && /减/.test(e.action);
    const add = !close && !reduce && /加/.test(e.action);
    const label = close ? "平仓" : lev ? "调杠杆" : add ? "加仓" : reduce ? "减仓" : /开/.test(e.action) ? "开仓" : e.action;
    const det = close ? `${fmtNum(e.qty)} ${esc(e.unit)} · 平 ${fmtPrice(e.price)}`
      : lev ? `${lev[1]} → ${lev[2]} · ${fmtNum(e.qty)} ${esc(e.unit)}`
      : (add || reduce) && e.prevQty != null ? `${fmtNum(e.prevQty)} → ${fmtNum(e.qty)} ${esc(e.unit)} · ${reduce ? `减 @ ${fmtPrice(e.price)}` : `均价 ${fmtPrice(e.entry)}`}`
      : `${fmtNum(e.qty)} ${esc(e.unit)} @ ${fmtPrice(e.entry)}`;
    return `<li><button type="button" class="tk-ev" data-act="trade" data-chat="${esc(e.chatId)}" data-id="${esc(e.id)}">
      <span class="tk-time">${fmtTime(e.at).replace(/^(\d\d:\d\d):\d\d$/, "$1")}</span>
      <span class="tk-kind${close || lev || reduce ? "" : " open"}">${many ? `${esc(e.who)} ` : ""}${label}</span>
      <b>${esc(e.coin)}</b>${sideTag(e)}
      <span class="tk-det">${det}</span>
      ${(close || reduce) && e.realized != null ? `<span class="tk-pnl ${pnlCls(e.realized)}" style="font-size:12px">${reduce ? "已实现 " : ""}${fmtSigned(e.realized)}${e.realizedPct == null ? "" : ` (${fmtSigned(e.realizedPct)}%)`}</span>` : ""}
    </button></li>`;
  };
  const box = $("#tkBox"), keep = box.scrollLeft;
  box.innerHTML = `<ol class="tk-track" aria-label="最近开平仓">${evs.map(item).join("")}</ol>`;
  box.scrollLeft = keep;
  tk.pos = keep;
}

async function openTrade(chat, id, key) {
  sel = null;
  const box = $("#modal");
  box.hidden = false;
  box.innerHTML = `<button type="button" class="scrim" data-act="close-modal" aria-label="关闭详情"></button><div class="dialog trade" role="dialog" aria-modal="true"><div class="loading">正在读取…</div></div>`;
  try {
    const qs = new URLSearchParams(id ? { chat, id } : { chat, key });
    const d = await api(`/api/trade?${qs}`);
    box.querySelector(".dialog").outerHTML = tradeHtml(d);
    box.querySelector(".d-close")?.focus();
  } catch (e) {
    box.querySelector(".dialog").innerHTML = `<div class="loading">读取失败：${esc(e.message)}</div>`;
  }
}

function pnlSvg(ser, color) {
  if (ser.length < 2) return `<div class="loading" style="padding:40px 0">快照还不够画曲线</div>`;
  const W = 600, H = 150, t0 = ser[0].t, t1 = ser.at(-1).t;
  const vals = ser.map((p) => p.v).concat(0);
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const X = (t) => 4 + ((t - t0) / Math.max(1, t1 - t0)) * (W - 8);
  const Y = (v) => H - 10 - ((v - lo) / Math.max(1e-9, hi - lo)) * (H - 24);
  const pts = ser.map((p) => `${X(p.t).toFixed(1)},${Y(p.v).toFixed(1)}`);
  // 播报停了以后的点是自己估的：从最后一个真快照开始画虚线
  const e0 = ser.findIndex((p) => p.est);
  const firstEst = e0 < 0 ? pts.length - 1 : Math.max(0, e0 - 1);
  const z = Y(0).toFixed(1);
  const lx = X(t1).toFixed(1), ly = Y(ser.at(-1).v).toFixed(1);
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="持仓期间浮动收益走势">
    <line x1="0" y1="${z}" x2="${W}" y2="${z}" stroke="var(--bar)" stroke-dasharray="4 4"/>
    <text x="${W - 4}" y="${Number(z) - 4}" text-anchor="end" font-size="10" fill="var(--muted)" font-family="JetBrains Mono, monospace">0</text>
    <path d="M${X(t0).toFixed(1)},${z} L${pts.join(" L")} L${lx},${z} Z" fill="${color}" fill-opacity=".12"/>
    <polyline points="${pts.slice(0, firstEst + 1).join(" ")}" fill="none" stroke="${color}" stroke-width="2.25" stroke-linejoin="round"/>
    ${firstEst < pts.length - 1 ? `<polyline points="${pts.slice(firstEst).join(" ")}" fill="none" stroke="${color}" stroke-width="2.25" stroke-dasharray="5 4" stroke-linejoin="round"/>` : ""}
    <circle cx="${lx}" cy="${ly}" r="4" fill="${color}"/>
  </svg>`;
}

function tradeHtml(d) {
  const base = d.close ?? d.cur ?? d.open ?? {};
  const closed = !!d.close;
  const pnl = closed ? d.close.realized : d.cur?.float ?? null;
  const pct = closed ? d.close.realizedPct : d.cur?.floatPct ?? null;
  const color = pnl < 0 ? "var(--red)" : "var(--green)";
  const t0 = d.open?.at, t1 = closed ? d.close.at : Date.now();
  const p = d.cur ?? base;
  const ser = d.series ?? [];
  const stat = (k, v, cls = "") => `<div><dt>${k}</dt><dd class="${cls}">${v}</dd></div>`;
  return `<div class="dialog trade" role="dialog" aria-modal="true" aria-label="${esc(base.coin)} 交易详情">
    <div class="t-head">
      <div style="flex:1;display:flex;flex-direction:column;gap:6px;min-width:0">
        <div class="row"><h2>${esc(base.coin)}</h2><span class="muted small">${esc(base.kind || "")}</span>${sideTag(base)}
          ${base.mode ? `<span class="t-tag">${esc(base.mode)}</span>` : ""}<span class="t-tag${closed ? "" : " live"}">${closed ? "已平仓" : d.cur ? "持仓中" : "未平仓"}</span></div>
        <span class="muted small">${esc(d.chatName)}${t0 ? ` · ${fmtTime(t0)} 开仓` : ""}${closed ? ` → ${fmtTime(d.close.at)} 平仓` : ""}</span>
      </div>
      <button type="button" class="d-close" data-act="close-modal" aria-label="关闭详情">${ICON.x}</button>
    </div>
    <div class="t-body">
      <div class="t-big">
        <div style="display:flex;flex-direction:column;gap:2px"><span class="muted small">${closed ? "已实现盈亏" : "浮动收益"}${d.cur?.est ? `<span class="tk-live" style="margin-left:6px"><span class="dot"></span>${esc(d.liveSrc)} 实时标记价</span>` : ""}</span><span class="v ${pnlCls(pnl)}">${fmtSigned(pnl)}</span></div>
        <span class="u ${pnlCls(pnl)}">USDT${pct == null ? "" : ` · ${fmtSigned(pct)}%`}</span>
        ${t0 ? `<span class="dur">持仓 ${fmtDur(t1 - t0)}</span>` : ""}
      </div>
      <figure class="t-chart">
        <figcaption><span>持仓期间浮动收益${ser.some((x) => x.est) ? "（实线：群里播报 · 虚线：按实时标记价每分钟记录）" : "（群里播报）"}</span><span>USDT</span></figcaption>
        ${pnlSvg(ser, color)}
        ${ser.length > 1 ? `<div class="foot"><span>${fmtTime(ser[0].t)}${t0 ? " 开仓" : ""}</span><span>${fmtTime(ser.at(-1).t)}${closed ? " 平仓" : " 最新"}</span></div>` : ""}
      </figure>
      <dl class="t-stats">
        ${stat("数量", `${fmtNum(base.qty)} ${esc(base.unit || "")}`)}
        ${stat("开仓均价", fmtPrice(base.entry))}
        ${!closed && breakEven(p) != null ? stat("保本价", fmtPrice(breakEven(p))) : ""}
        ${stat(closed ? "平仓价格" : "标记价格", fmtPrice(closed ? d.close.price : p.mark ?? p.price))}
        ${stat("保证金", fmtNum(p.margin))}
        ${stat("实际杠杆", p.realLev ? `${p.realLev}x` : "—")}
        ${stat("强平价格", fmtPrice(p.liq))}
        ${stat("最大浮盈", fmtSigned(d.maxUp), pnlCls(d.maxUp))}
        ${stat("最大浮亏", d.maxDown == null ? "—" : fmtSigned(Math.min(0, d.maxDown)), pnlCls(Math.min(0, d.maxDown ?? 0)))}
      </dl>
    </div>
    <div class="d-foot"><span class="note">${d.cur?.est ? `仓位来自群里 ${fmtTime(d.snapAt)} 的播报；浮盈、保证金按 ${esc(d.liveSrc)} 实时标记价计算，强平价和实际杠杆是播报时的数值` : "数据来自群里的实盘播报"}</span>
      <button type="button" class="btn" data-act="close-modal">关闭</button></div>
  </div>`;
}

// 滚动播报：自动往左走，到最旧一条停 3 秒再回到最新；鼠标放上去停下，滚轮或按住拖动可以前后翻，两头到底就停，松开 3 秒后继续走
const tk = { pos: 0, last: 0, hover: false, resumeAt: 0, endAt: 0, drag: null, moved: false };
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
function tkFrame(ts) {
  const box = $("#tkBox");
  const dt = tk.last ? Math.min(100, ts - tk.last) / 1000 : 0;
  tk.last = ts;
  if (box && document.body.dataset.page === "board" && !tk.hover && !tk.drag && Date.now() > tk.resumeAt && !reduceMotion.matches && !tickerFolded() && box.querySelector(".tk-track")) {
    const max = box.scrollWidth - box.clientWidth;
    if (max > 0 && tk.pos >= max - 1) {
      tk.endAt ||= Date.now();
      if (Date.now() - tk.endAt > 3000) { tk.endAt = 0; tk.pos = box.scrollLeft = 0; }
    } else if (max > 0) {
      tk.endAt = 0;
      tk.pos = Math.min(max, tk.pos + 40 * dt); // 每秒 40px
      box.scrollLeft = tk.pos;
    }
  }
  requestAnimationFrame(tkFrame);
}
requestAnimationFrame(tkFrame);
{
  const box = $("#tkBox");
  const hold = () => { tk.resumeAt = Date.now() + 3000; };
  box.addEventListener("mouseenter", () => { tk.hover = true; });
  box.addEventListener("mouseleave", () => { tk.hover = false; hold(); });
  box.addEventListener("focusin", () => { tk.hover = true; });
  box.addEventListener("focusout", () => { tk.hover = false; hold(); });
  box.addEventListener("wheel", (e) => {
    e.preventDefault();
    box.scrollLeft += Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    tk.pos = box.scrollLeft;
    hold();
  }, { passive: false });
  // 触摸滑动、键盘聚焦带来的滚动要同步位置；自动滚动自己的取整误差忽略
  box.addEventListener("scroll", () => { if (!tk.drag && Math.abs(box.scrollLeft - tk.pos) > 1) tk.pos = box.scrollLeft; });
  box.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    tk.drag = { x: e.clientX, left: box.scrollLeft, id: e.pointerId };
    tk.moved = false;
  });
  box.addEventListener("pointermove", (e) => {
    if (!tk.drag) return;
    const dx = e.clientX - tk.drag.x;
    if (!tk.moved && Math.abs(dx) > 4) { tk.moved = true; box.classList.add("dragging"); box.setPointerCapture(tk.drag.id); }
    if (tk.moved) box.scrollLeft = tk.drag.left - dx;
  });
  const end = () => {
    if (!tk.drag) return;
    tk.drag = null;
    box.classList.remove("dragging");
    tk.pos = box.scrollLeft;
    hold();
  };
  box.addEventListener("pointerup", end);
  box.addEventListener("pointercancel", end);
  // 拖动结束时别顺手点开弹窗
  box.addEventListener("click", (e) => { if (tk.moved) { e.stopPropagation(); e.preventDefault(); tk.moved = false; } }, true);
}

$("#tkFold").addEventListener("click", () => {
  if (phoneLayout.matches) P.phoneTickerMini = !tickerFolded();
  else P.tickerMini = !P.tickerMini;
  savePrefs();
  renderTicker();
});

// ---------- 授权 ----------
function loginLinks(login) {
  if (!login.url) return "<p>正在获取飞书授权链接…</p>";
  let url;
  try { url = new URL(login.url); } catch { return '<p class="err">授权链接无效，请取消后重试。</p>'; }
  if (url.protocol !== "https:" || !/(^|\.)(feishu\.cn|larksuite\.com)$/.test(url.hostname)) {
    return '<p class="err">无法确认授权链接来自飞书，请取消后重试。</p>';
  }
  const link = (href, label, primary = false) =>
    `<a class="btn${primary ? " primary" : ""}" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  const setup = login.step === "config";
  const browserLabel = setup ? "在浏览器中创建飞书应用" : "在此浏览器中授权";
  if (!url.hostname.endsWith(".feishu.cn")) return link(url.href, browserLabel, true);
  const client = new URL("https://applink.feishu.cn/client/web_url/open");
  client.searchParams.set("mode", "window");
  client.searchParams.set("url", url.href);
  return `${link(client.href, setup ? "用飞书客户端创建应用" : "用飞书客户端授权", true)}${link(url.href, browserLabel)}`;
}

function renderAuth() {
  const el = $("#authOverlay");
  const notice = $("#syncNotice");
  notice.hidden = !!auth.loggedIn;
  notice.innerHTML = auth.remote
    ? "飞书未连接，当前显示已保存的记录。请从看板管理页重新授权。"
    : '正在显示已保存的记录。<button class="btn" data-act="login">授权飞书</button>';
  if (auth.loggedIn || auth.remote || el.dataset.dismissed === "yes") {
    el.hidden = true;
    el.innerHTML = "";
    return;
  }
  const L = auth.login ?? {};
  const busy = L.step === "auth" || L.step === "config";
  el.hidden = false;
  el.innerHTML = `<div class="scrim" style="backdrop-filter:blur(6px)"></div><div class="auth-card">
    <h2>连接飞书</h2>
    <p>${auth.user ? `上次授权的账号是 <strong>${esc(auth.user)}</strong>。请使用有应用权限的账号，确认后看板会自动同步。` : "使用有应用权限的飞书账号授权，确认后看板会自动同步。"}</p>
    <ul><li>看板只读取群列表、群消息和图片</li><li>无需把机器人拉进群，看板不会发消息</li><li>飞书 CLI 会将凭据保存在运行看板的电脑或服务器上</li></ul>
    ${!auth.cli ? `<p class="err">没找到 lark-cli。按 README 安装好后重启看板。</p>` : ""}
    ${busy ? `${loginLinks(L)}
      <button type="button" class="btn" data-act="login-cancel">取消</button>`
      : `<button type="button" class="btn primary" data-act="login" ${auth.cli ? "" : "disabled"}>授权飞书</button>`}
    ${L.step === "error" ? `<p class="err">${esc(L.error)}</p>` : ""}
    <button type="button" class="btn" data-act="view-cache">先看已保存的记录</button>
    ${auth.error && !busy ? `<p class="err">${esc(auth.error)}</p>` : ""}
  </div>`;
}

// ---------- 事件 ----------
document.addEventListener("click", async (e) => {
  const t = e.target.closest("[data-act]");
  if (!t) return;
  const id = t.dataset.id, act = t.dataset.act;
  switch (act) {
    case "filter": P.filter = id; savePrefs(); schedule("board"); break;
    case "kw-del": P.keywords.splice(Number(t.dataset.i), 1); savePrefs(); schedule("board", "radar"); break;
    case "side-tab": P.sideTab = id; savePrefs(); schedule("side"); break;
    case "radar-tab": P.radarTab = id; savePrefs(); schedule("radar"); break;
    case "toggle": break; // 交给 change 事件
    case "toggle-off": await setBoard(board.filter((x) => x !== id)); break;
    case "left": case "right": {
      const i = board.indexOf(id), j = i + (act === "left" ? -1 : 1);
      if (j < 0 || j >= board.length) break;
      const b = board.slice(); b.splice(i, 1); b.splice(j, 0, id);
      await setBoard(b);
      break;
    }
    case "collapse": P.coll[id] = true; savePrefs(); schedule(`col:${id}`); break;
    case "expand": delete P.coll[id]; savePrefs(); schedule(`col:${id}`); break;
    case "read": markRead(id); schedule(`col:${id}`, "side"); break;
    case "copy": copy(t.dataset.addr); break;
    case "trade": openTrade(t.dataset.chat, t.dataset.id, t.dataset.key); break;
    case "detail": openDetail(t.dataset.addr); break;
    case "close-modal": closeDetail(); break;
    case "search-more": t.disabled = true; openSearch(true); break;
    case "found-open": openContext(Number(t.dataset.i)); break;
    case "found-back": backToResults(); break;
    case "range": range = id; if (sel) openDetail(sel); break;
    case "img": {
      const lb = $("#lightbox");
      lb.hidden = false;
      lb.innerHTML = `<button type="button" class="scrim" data-act="close-img" aria-label="关闭图片"></button><img src="${esc(t.dataset.src)}" alt="">`;
      break;
    }
    case "close-img": $("#lightbox").hidden = true; $("#lightbox").innerHTML = ""; break;
    case "view-cache": $("#authOverlay").dataset.dismissed = "yes"; renderAuth(); break;
    case "login": delete $("#authOverlay").dataset.dismissed; renderAuth(); await api("/api/login", { method: "POST" }).catch((err) => toast(err.message)); break;
    case "login-cancel": await api("/api/login/cancel", { method: "POST" }).catch(() => {}); break;
    case "refresh-chats": chats = await api("/api/chats?refresh=1").catch(() => chats); schedule("side", "board"); toast("群列表已刷新"); break;
  }
});

document.addEventListener("change", (e) => {
  const t = e.target;
  if (t.dataset.act === "toggle") {
    const id = t.dataset.id;
    if (t.checked && !board.includes(id)) { P.lastRead[id] ??= Date.now(); savePrefs(); setBoard(board.concat([id])); }
    else if (!t.checked) setBoard(board.filter((x) => x !== id));
  }
});

$("#newBtn").addEventListener("click", () => { for (const id of board) markRead(id); P.filter = P.filter === "fresh" ? "all" : P.filter; savePrefs(); schedule("board", "side"); });
$("#notifyBtn").addEventListener("click", async () => {
  if (!P.notify && "Notification" in window && Notification.permission !== "granted") {
    const p = await Notification.requestPermission();
    if (p !== "granted") { toast("浏览器没有允许通知"); return; }
  }
  P.notify = !P.notify;
  savePrefs();
  renderTop();
});
let drawerOpen = false;
function applySide() {
  const overlay = phoneLayout.matches && drawerOpen;
  const hidden = phoneLayout.matches ? !drawerOpen : P.sideHidden;
  $(".app").classList.toggle("side-off", hidden);
  $(".main").inert = overlay;
  const b = $("#sideBtn");
  b.setAttribute("aria-expanded", String(!hidden));
  b.setAttribute("aria-label", hidden ? "显示群列表" : "隐藏群列表");
  b.setAttribute("aria-controls", "sidePanel");
}
function closeDrawer() {
  if (!drawerOpen) return;
  drawerOpen = false;
  applySide();
  $("#sideBtn").focus({preventScroll:true});
}
applySide();
$("#sideBtn").addEventListener("click", () => {
  if (phoneLayout.matches) drawerOpen = true;
  else { P.sideHidden = !P.sideHidden; savePrefs(); }
  applySide();
  if (drawerOpen) $("#sideClose").focus({preventScroll:true});
});
$("#sideMask").addEventListener("click", closeDrawer);
$("#sideClose").addEventListener("click", closeDrawer);
$("#phoneFilter").addEventListener("click", (e) => {
  const open = $(".main").classList.toggle("show-filters");
  e.currentTarget.setAttribute("aria-expanded", String(open));
});
$("#themeBtn").addEventListener("click", () => {
  P[phoneLayout.matches ? "phoneTheme" : "theme"] = currentTheme() === "dark" ? "light" : "dark";
  savePrefs();
  applyTheme();
  schedule("board", "radar", "side");
});
$("#q").addEventListener("input", (e) => { q = e.target.value.trim(); $("#qAll").hidden = !q; schedule("board"); });
$("#q").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); if (phoneLayout.matches) e.target.blur(); openSearch(); } }); // 输入法选词的回车不算
$("#qAll").addEventListener("click", () => openSearch());
$("#sideQ").addEventListener("input", (e) => { sideQ = e.target.value.trim(); schedule("side"); });
$("#kwForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $("#kwInput").value.trim();
  if (v && !P.keywords.includes(v)) { P.keywords.push(v); savePrefs(); schedule("board", "radar"); }
  $("#kwInput").value = "";
});
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); $("#q").focus(); }
  if (e.key === "Escape") { if (!$("#lightbox").hidden) { $("#lightbox").hidden = true; } else if (!$("#modal").hidden) closeDetail(); else closeDrawer(); }
});

// 飞书已清掉的图片：换成一行说明，不留破图
document.addEventListener("error", (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement) || !img.closest(".img")) return;
  const btn = img.closest(".img");
  const note = document.createElement("span");
  note.className = "muted small";
  note.style.cssText = "padding:6px 10px;display:block";
  note.textContent = "[图片已失效]";
  btn.replaceWith(note);
}, true);

// 拖动换列
let dragId = null;
const boardEl = $("#board");

// 手机上每次显示一个群。群切换只影响当前设备，不会调整电脑端看板的顺序。
const groupNav = $("#groupNav");
const fullSearch = $("#q").placeholder;
let groupSignature = "";
function groupIds() { return [...(board.length ? board : ["empty"]), "radar"]; }
function showActiveGroup(id) {
  for (const col of boardEl.children) {
    const key = col.dataset.id || (col.id === "radar" ? "radar" : "empty");
    col.classList.toggle("show-group", key === id);
  }
  for (const button of groupNav.children) {
    const active = button.dataset.group === id;
    button.setAttribute("aria-pressed", String(active));
    if (!active) continue;
    const left = button.offsetLeft, right = left + button.offsetWidth;
    if (left < groupNav.scrollLeft) groupNav.scrollLeft = left;
    else if (right > groupNav.scrollLeft + groupNav.clientWidth) groupNav.scrollLeft = right - groupNav.clientWidth;
  }
}
function renderGroupNav() {
  if (!phoneLayout.matches) return;
  const items = groupIds().map(id => [id, id === "radar" ? "地址雷达" : id === "empty" ? "群消息" : chatName(id), freshCount(id)]);
  const sig = JSON.stringify(items);
  if (sig === groupSignature) return;
  groupSignature = sig;
  groupNav.innerHTML = items.map(([id,name,n]) =>
    `<button type="button" data-group="${esc(id)}" aria-label="${esc(name)}"><span>${esc(name)}</span>${n ? `<b>${n > 99 ? "99+" : n}</b>` : ""}</button>`).join("");
  restoreGroup();
}
function restoreGroup() {
  if (!phoneLayout.matches) return;
  const ids = groupIds();
  showActiveGroup(ids.includes(P.mobileGroup) ? P.mobileGroup : ids[0]);
}
function chooseGroup(id) {
  if (!id || !phoneLayout.matches) return;
  if (id !== P.mobileGroup) { P.mobileGroup = id; savePrefs(); }
  showActiveGroup(id);
}
groupNav.addEventListener("click", e => chooseGroup(e.target.closest("[data-group]")?.dataset.group));
// 仅识别明确的横向轻扫，保留消息的纵向滚动、双指缩放和屏幕边缘的系统手势。
let swipeStart;
boardEl.addEventListener("touchstart", e => {
  const t = e.touches[0];
  swipeStart = phoneLayout.matches && e.touches.length === 1 && t.clientX > 24 && t.clientX < innerWidth - 24
    ? { x:t.clientX, y:t.clientY, at:e.timeStamp } : null;
}, {passive:true});
boardEl.addEventListener("touchcancel", () => { swipeStart = null; }, {passive:true});
boardEl.addEventListener("touchend", e => {
  const start = swipeStart;
  swipeStart = null;
  if (!start || e.touches.length || e.timeStamp - start.at > 700) return;
  const t = e.changedTouches[0];
  const dx = t.clientX - start.x, dy = t.clientY - start.y;
  if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
  const ids = groupIds();
  const current = Math.max(0, ids.indexOf(P.mobileGroup));
  chooseGroup(ids[current + (dx < 0 ? 1 : -1)]);
}, {passive:true});
new ResizeObserver(restoreGroup).observe(boardEl);
function adaptLayout() {
  drawerOpen = false;
  applyTheme();
  applySide();
  $("#q").placeholder = phoneLayout.matches ? "搜索消息、发送人" : fullSearch;
  groupSignature = "";
  renderTicker();
  schedule("board", "radar", "side");
}
phoneLayout.addEventListener("change", adaptLayout);
adaptLayout();

// Safari 打开键盘后，动态视口高度有时仍包含被键盘遮住的区域。
function fitKeyboard() {
  const viewport = window.visualViewport;
  const editing = phoneLayout.matches && viewport && viewport.scale === 1 &&
    document.activeElement instanceof HTMLInputElement && innerHeight - viewport.height > 100;
  document.body.classList.toggle("editing", !!editing);
  if (editing) document.body.style.setProperty("--editing-height", viewport.height + "px");
}
window.visualViewport?.addEventListener("resize", fitKeyboard);
document.addEventListener("focusin", fitKeyboard);
document.addEventListener("focusout", fitKeyboard);

boardEl.addEventListener("dragstart", (e) => {
  const h = e.target.closest?.("[data-drag]");
  if (!h) return;
  dragId = h.dataset.drag;
  e.dataTransfer.effectAllowed = "move";
  e.dataTransfer.setData("text/plain", dragId);
  h.closest(".col").classList.add("dragging");
});
boardEl.addEventListener("dragover", (e) => {
  if (!dragId) return;
  const col = e.target.closest(".col[data-id]");
  if (!col) return;
  e.preventDefault();
  for (const c of boardEl.querySelectorAll(".col.over")) if (c !== col) c.classList.remove("over");
  if (col.dataset.id !== dragId) col.classList.add("over");
});
boardEl.addEventListener("drop", (e) => {
  const col = e.target.closest(".col[data-id]");
  if (!dragId || !col) return;
  e.preventDefault();
  const to = col.dataset.id;
  if (to !== dragId) {
    const b = board.slice();
    b.splice(b.indexOf(dragId), 1);
    b.splice(b.indexOf(to) + (board.indexOf(dragId) < board.indexOf(to) ? 1 : 0), 0, dragId);
    setBoard(b);
  }
});
boardEl.addEventListener("dragend", () => {
  dragId = null;
  for (const c of boardEl.querySelectorAll(".col.dragging, .col.over")) c.classList.remove("dragging", "over");
});

// 拖边改宽
let rs = null;
boardEl.addEventListener("pointerdown", (e) => {
  const h = e.target.closest("[data-resize]");
  if (!h) return;
  e.preventDefault();
  const id = h.dataset.resize;
  rs = { id, x: e.clientX, w: P.widths[id] ?? 300, col: h.closest(".col") };
  h.setPointerCapture(e.pointerId);
});
boardEl.addEventListener("pointermove", (e) => {
  if (!rs) return;
  const w = Math.max(240, Math.min(640, Math.round(rs.w + e.clientX - rs.x)));
  P.widths[rs.id] = w;
  rs.col.style.flexBasis = `${w}px`;
  const lab = rs.col.querySelector(".col-w");
  if (lab) lab.textContent = `${w}px`;
});
boardEl.addEventListener("pointerup", () => { if (rs) { rs = null; savePrefs(); } });
boardEl.addEventListener("dblclick", (e) => {
  const h = e.target.closest("[data-resize]");
  if (h) { delete P.widths[h.dataset.resize]; savePrefs(); schedule(`col:${h.dataset.resize}`); }
});
boardEl.addEventListener("keydown", (e) => {
  const h = e.target.closest("[data-resize]");
  if (!h || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
  e.preventDefault();
  const id = h.dataset.resize;
  P.widths[id] = Math.max(240, Math.min(640, (P.widths[id] ?? 300) + (e.key === "ArrowLeft" ? -20 : 20)));
  savePrefs();
  const col = h.closest(".col");
  col.style.flexBasis = `${P.widths[id]}px`;
  col.querySelector(".col-w").textContent = `${P.widths[id]}px`;
});

// ---------- 数据 ----------
function notify(m) {
  if (!desktopEnabled() || !("Notification" in window) || Notification.permission !== "granted") return;
  const n = new Notification(`${chatName(m.chatId)} · ${m.sender}`, { body: m.text.slice(0, 120), tag: m.id, silent: false });
  n.onclick = () => { window.focus(); n.close(); };
}

async function loadAll(feedRequest = api("/api/feed")) {
  const f = await feedRequest;
  auth = f.auth; board = f.board; radar = f.radar; status = f.status; traders = f.traders ?? [];
  renderTicker();
  for (const [id, list] of Object.entries(f.chats)) feed[id] = list;
  for (const id of board) P.lastRead[id] ??= loadedAt;
  savePrefs();
  renderAuth();
  if (auth.loggedIn) chats = await api("/api/chats").catch(() => []);
  schedule("board", "radar", "side");
}

function connect() {
  const es = new EventSource("/api/events");
  connectAlerts(es, desktopEnabled);
  es.addEventListener("msgs", (ev) => {
    const { chatId, items } = JSON.parse(ev.data);
    const list = feed[chatId] ?? [];
    const have = new Set(list.map((m) => m.id));
    const fresh = items.filter((m) => !have.has(m.id));
    if (!fresh.length) return;
    feed[chatId] = list.concat(fresh).sort((a, b) => b.ts - a.ts).slice(0, 200);
    for (const m of fresh) if (isFresh(m)) {
      flashIds.add(m.id);
      setTimeout(() => flashIds.delete(m.id), 2000);
      if (!m.isEagleSignal && (hasKw(m) || m.mention)) notify(m);
    }
    schedule(`col:${chatId}`, "side");
  });
  es.addEventListener("traders", (ev) => { traders = JSON.parse(ev.data); renderTicker(); });
  es.addEventListener("trade", (ev) => {
    const { name, ev: e } = JSON.parse(ev.data);
    if (e.at < Date.now() - 5 * 60_000) return; // 补历史时的旧信号不提醒
    const pnl = /平/.test(e.action) && e.realized != null ? ` ${fmtSigned(e.realized)} USDT` : "";
    const line = `${name} ${e.action} ${e.coin} ${e.long ? "做多" : "做空"} ${e.lev ?? ""}x${pnl}`;
    toast(line);
    if (desktopEnabled() && "Notification" in window && Notification.permission === "granted") new Notification(`实盘播报 · ${name}`, { body: line, tag: e.id });
  });
  es.addEventListener("radar", (ev) => { radar = JSON.parse(ev.data); schedule("radar", "board"); });
  es.addEventListener("status", (ev) => {
    const prev = JSON.stringify(status.errors ?? {});
    status = JSON.parse(ev.data);
    if (JSON.stringify(status.errors) !== prev) schedule("side", "board");
    else renderTop();
  });
  es.addEventListener("chats", (ev) => { chats = JSON.parse(ev.data); schedule("side", "board", "radar"); });
  es.addEventListener("auth", async (ev) => {
    const was = auth.loggedIn;
    auth = JSON.parse(ev.data);
    renderAuth();
    renderTop();
    if (auth.loggedIn && !was) await loadAll();
  });
  es.onerror = () => { $("#statusText").textContent = "本地服务已断开"; $("#statusPill").classList.add("bad"); };
  es.addEventListener("hello", () => { if (auth.loggedIn !== undefined) loadAll().catch(() => {}); });
}

renderTop();
const firstFeed = api("/api/feed");
export const eagleEnabled = firstFeed.then(f => f.status.eagleEnabled !== false, () => false);
loadAll(firstFeed).catch((e) => toast(`读取失败：${e.message}`));
connect();
setInterval(() => { schedule("board"); renderTicker(); }, 30_000); // 刷新活跃度柱和“今天/昨天”时间格式
