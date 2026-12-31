// 飞书群看板 · 本地服务：用 lark-cli（你本人的账号、只读）轮询群消息，给 public/ 里的页面提供数据。
import http from "node:http";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { readFileSync, writeFileSync, existsSync, mkdirSync, createReadStream, statSync, renameSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exec } from "node:child_process";
import * as lark from "./lib/lark.mjs";
import { extractAddresses, tokenInfo, candles, priceAt } from "./lib/market.mjs";
import { EagleArchive } from "./lib/eagle.mjs";
import { EagleAlerts } from "./lib/alerts.mjs";
import { privateHttps } from "./lib/private-https.mjs";
import { parseTrade } from "./lib/trader.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(ROOT, "data");
const IMG_DIR = path.join(DATA, "images");
const STATE_FILE = path.join(DATA, "state.json");
const PORT = Number(process.env.PORT) || 5178;
const mobileFile = path.join(DATA, "mobile.json");
const mobile = existsSync(mobileFile) ? JSON.parse(readFileSync(mobileFile, "utf8")) : null;
const configFile = path.join(DATA, "board.json");
const config = existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : {};
const EAGLE_CHAT = process.env.FEISHU_BOARD_EAGLE_CHAT || config.eagleChatId || null;
const pushEnabled = config.pushEnabled !== false;
const BOARD_PAGE = 50;       // 看板上的群每轮取最新 50 条
const SCAN_PAGE = 20;        // 其余群只抽地址，取最新 20 条
const SCAN_EVERY_MS = 90_000;
const KEEP_PER_CHAT = 200;
const TRADER_EVERY_MS = 20_000; // 实盘播报群（每分钟一条快照）单独 20 秒拉一次
const SERIES_KEEP = 4 * 1440;   // 浮盈曲线最多留 4 天的分钟点
const LIVE_EVERY_MS = 30_000;   // 播报停了以后，自己按交易所标记价重算持仓的间隔
const SNAP_STALE_MS = 60_000;     // 群里现在只在开/加/平仓后发持仓，平时都按实时标记价算
const TRADER_MIN_MSGS = 3;        // 一个群里至少出现这么多条播报格式的消息，才认作实盘播报群
const TRADER_PARSER_V = 3;        // 解析规则变了就重新往回翻，按消息 ID 覆盖旧的开平仓记录
mkdirSync(IMG_DIR, { recursive: true });

const log = (...a) => console.log(new Date().toLocaleTimeString("zh-CN", { hour12: false }), ...a);

// ---------- 持久化状态 ----------
const saved = (() => { try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { return {}; } })();
const S = {
  bin: lark.findCli(ROOT),
  auth: { cli: false, app: false, loggedIn: false, user: null, openId: null, error: null },
  login: { step: "idle", url: null, error: null },
  chats: [], chatsAt: 0,
  board: Array.isArray(saved.board) ? saved.board : [],
  msgs: new Map(),          // chatId -> 消息数组（新→旧）
  seen: new Set(),
  chatErr: new Map(),       // chatId -> { error, until }
  addrs: new Map(Object.entries(saved.addrs ?? {})), // addr -> 地址记录
  texts: new Map(),         // 规范化文本 -> { text, chats: Map(chatId -> ts) }
  round: { n: 0, ms: 0, at: 0, error: null },
  lastScan: 0,
  traders: new Map(Object.entries(saved.traders ?? {})), // chatId -> { name, snap, events, series, backfilled }
  lastTrader: 0,
  lastLive: 0,
};
for (const a of S.addrs.values()) a.mentions ??= [];
for (const tr of S.traders.values()) {
  if (tr.v !== TRADER_PARSER_V) { tr.backfilled = false; tr.v = TRADER_PARSER_V; }
  tr.live = null;
}

const eagle = new EagleArchive(path.join(DATA,"eagle.json"));
let eagleLastSync = null;
let eagleError = null;
if (S.traders.has(EAGLE_CHAT) && !eagle.messages.size) S.traders.get(EAGLE_CHAT).backfilled = false;
for (const signal of ["SIGTERM","SIGINT"]) process.once(signal,() => {
  if (saveTimer) flushState();
  eagle.flush();
  process.exit(0);
});
function eagleView() { return {...eagle.view(),lastSync:eagleLastSync,error:eagleError}; }

let saveTimer = null;
function flushState() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const addrs = {};
  for (const [k, v] of S.addrs) addrs[k] = { ...v, mentions: v.mentions.slice(-60) };
  const tmp = STATE_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify({ board: S.board, addrs, traders: Object.fromEntries(S.traders) }), { mode: 0o600 });
  renameSync(tmp, STATE_FILE);
}
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushState, 1500);
}

// ---------- SSE ----------
const clients = new Map();
let secureUrl = () => null;
const alerts = new EagleAlerts({ file:path.join(DATA,"eagle-alerts.json"), host:mobile?.httpsHost, emit, pushEnabled });
function emit(type, data) {
  const line = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const [res, remote] of clients) {
    if (remote && type === "auth") res.write(`event: auth\ndata: ${JSON.stringify(authView(true))}\n\n`);
    else res.write(line);
  }
}

// ---------- 认证 ----------
async function refreshAuth() {
  S.bin = lark.findCli(ROOT);
  try { S.auth = await lark.authStatus(S.bin); } catch (e) { S.auth = { ...S.auth, error: e.message }; }
  return S.auth;
}

function openBrowser(url) {
  if (process.platform === "win32") exec(`start "" "${url.replace(/"/g, "")}"`);
  else exec(`${process.platform === "darwin" ? "open" : "xdg-open"} '${url.replace(/'/g, "")}'`);
}

let loginSeq = 0, loginChild = null;
async function startLogin() {
  if (S.login.step === "config" || S.login.step === "auth") return;
  const seq = ++loginSeq;
  const alive = () => seq === loginSeq;
  const setUrl = (url) => {
    S.login = { ...S.login, url };
    emit("auth", authView());
    // 创建应用与登录都由用户选择客户端，避免系统浏览器自动选用另一个账号。
  };
  S.login = { step: "auth", url: null, error: null };
  emit("auth", authView());
  try {
    if (!S.bin) throw new Error("未找到 lark-cli，安装方法见 README");
    const cur = await refreshAuth();
    if (!alive()) return;
    if (cur.loggedIn) {
      S.login = { step: "done", url: null, error: null };
      return;
    }
    if (!cur.app) {
      S.login = { ...S.login, step: "config" };
      const r = await lark.run(S.bin, ["config", "init", "--new"], {
        timeout: 10 * 60_000, onSpawn: (c) => { loginChild = c; },
        onStderr: (d) => { const u = /https?:\/\/\S+/.exec(d)?.[0]; if (u && !S.login.url) setUrl(u); },
      });
      if (!alive()) return;
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n").at(-1) || "创建飞书应用失败");
      S.login = { step: "auth", url: null, error: null };
    }
    const init = await lark.run(S.bin, ["auth", "login", "--scope", lark.SCOPES, "--no-wait", "--json"], { onSpawn: (c) => { loginChild = c; } });
    if (!alive()) return;
    const out = init.stdout.trim();
    let j = {};
    try { j = JSON.parse(out.slice(Math.max(0, out.indexOf("{")))); } catch { /* 下面报错 */ }
    if (!j.device_code || !j.verification_url) throw new Error(`lark-cli 没给出授权链接：${(init.stderr || out).trim().slice(0, 200)}`);
    setUrl(j.verification_url);
    const done = await lark.run(S.bin, ["auth", "login", "--device-code", j.device_code, "--json"], { timeout: 10 * 60_000, onSpawn: (c) => { loginChild = c; } });
    if (!alive()) return;
    if (done.code !== 0) {
      const reason = done.stderr + done.stdout;
      if (done.signal || /expired|timeout|过期|超时/i.test(reason))
        throw new Error("授权链接已过期，请重新点击「授权飞书」。");
      if (/access.denied|permission|无权限|拒绝/i.test(reason))
        throw new Error("飞书未允许本次授权，请确认当前账号有应用使用权限。");
      throw new Error("飞书授权未完成，请检查网络和账号权限后重试。");
    }
    S.login = { step: "done", url: null, error: null };
    await refreshAuth();
    log("飞书授权完成：", S.auth.user);
    S.chatsAt = 0;
  } catch (e) {
    if (alive()) S.login = { step: "error", url: null, error: e.message };
  } finally {
    if (alive()) {
      loginChild = null;
      emit("auth", authView());
    }
  }
}

function cancelLogin() {
  loginSeq++;
  loginChild?.kill();
  S.login = { step: "idle", url: null, error: null };
  emit("auth", authView());
}

const authView = (remote = false) => remote
  ? { loggedIn: S.auth.loggedIn, remote: true }
  : { ...S.auth, login: S.login };

// ---------- 群与消息 ----------
async function ensureChats(force = false) {
  if (!force && S.chats.length && Date.now() - S.chatsAt < 5 * 60_000) return S.chats;
  S.chats = await lark.listChats(S.bin);
  S.chatsAt = Date.now();
  emit("chats", S.chats);
  return S.chats;
}

const chatName = (id) => S.chats.find((c) => c.id === id)?.name ?? id;
const normText = (t) => t.replace(/\s+/g, "").replace(/[，。！？,.!?~～…]+$/g, "").toLowerCase();

function recordAddress(addr, msg) {
  let a = S.addrs.get(addr);
  if (!a) {
    a = { addr, firstTs: msg.ts, firstChat: msg.chatId, firstSender: msg.sender, mentions: [], info: null, firstPrice: null, checked: false };
    S.addrs.set(addr, a);
  }
  if (a.mentions.some((x) => x.id === msg.id)) return;
  a.mentions.push({ id: msg.id, chatId: msg.chatId, chatName: chatName(msg.chatId), sender: msg.sender, ts: msg.ts, text: msg.text.slice(0, 200) });
  a.mentions.sort((x, y) => x.ts - y.ts);
  if (msg.ts < a.firstTs) { a.firstTs = msg.ts; a.firstChat = msg.chatId; a.firstSender = msg.sender; a.firstPrice = null; }
  void resolveToken(a);
  save();
}

async function resolveToken(a) {
  try {
    const info = await tokenInfo(a.addr);
    a.checked = true;
    if (!info) return;
    a.info = info;
    if (a.firstPrice == null && info.priceUsd) {
      const ageSec = Date.now() / 1000 - a.firstTs / 1000;
      a.firstPrice = ageSec > 300 ? (await priceAt(info.chainId, info.pair, a.firstTs / 1000)) ?? info.priceUsd : info.priceUsd;
    }
    save();
    emit("radar", radarView());
  } catch (e) {
    log("查行情失败", a.addr.slice(0, 10), e.message);
  }
}

function recordText(msg) {
  const n = normText(msg.text);
  if (n.length < 6 || n.startsWith("[")) return;
  let t = S.texts.get(n);
  if (!t) { t = { text: msg.text.slice(0, 120), chats: new Map(), count: 0, firstTs: msg.ts }; S.texts.set(n, t); }
  t.count++;
  t.firstTs = Math.min(t.firstTs, msg.ts);
  if (!t.chats.has(msg.chatId)) t.chats.set(msg.chatId, msg.ts);
  if (S.texts.size > 5000) S.texts.delete(S.texts.keys().next().value);
}

// ---------- 实盘播报 ----------
const posKey = (p) => `${p.coin}|${p.long ? "L" : "S"}`;
const backfilling = new Set();
const tradeCand = new Map(); // chatId -> 已见过的播报格式消息 id；凑够 TRADER_MIN_MSGS 条才认作实盘播报群

/** 识别并记录一条实盘播报；不是播报返回 false */
function recordTrade(chatId, msg, live) {
  const t = parseTrade(msg.text, msg.ts);
  if (!t) return false;
  let tr = S.traders.get(chatId);
  if (!tr) {
    // 普通群里有人转贴一两条持仓，不能就此把这个群当成实盘播报群（会一直按旧持仓算浮盈）
    const seen = tradeCand.get(chatId) ?? new Set();
    seen.add(msg.id);
    tradeCand.set(chatId, seen);
    if (seen.size < TRADER_MIN_MSGS) return false;
    tradeCand.delete(chatId);
    tr = { name: t.trader, snap: null, events: [], series: [], backfilled: false, v: TRADER_PARSER_V };
    S.traders.set(chatId, tr);
  }
  if (t.kind === "snapshot") {
    if (!tr.snap || t.at >= tr.snap.at) { tr.snap = { at: t.at, positions: t.positions, totals: t.totals }; tr.live = null; }
    if (!tr.series.some((p) => p.t === t.at)) {
      tr.series.push({ t: t.at, f: Object.fromEntries(t.positions.map((p) => [posKey(p), p.float])) });
      if (tr.series.length > 1 && tr.series.at(-2).t > t.at) tr.series.sort((a, b) => a.t - b.t);
      if (tr.series.length > SERIES_KEEP) tr.series.splice(0, tr.series.length - SERIES_KEEP);
    }
  } else {
    const ev = { id: msg.id, at: t.at, action: t.action, ...t.pos };
    const i = tr.events.findIndex((e) => e.id === msg.id);
    if (i >= 0) tr.events[i] = ev;
    else {
      applySignal(tr, ev);
      tr.events.push(ev);
      tr.events.sort((a, b) => a.at - b.at);
      if (tr.events.length > 300) tr.events.shift();
      if (live && chatId !== EAGLE_CHAT) emit("trade", { chatId, name: tr.name, ev });
    }
  }
  if (!tr.backfilled) void backfill(chatId);
  save();
  return true;
}

/** 信号比最新快照还新时，用它更新持仓：平仓删掉，开/加/调整覆盖（信号里缺的字段沿用旧值） */
function applySignal(tr, ev) {
  if (!tr.snap || ev.at <= tr.snap.at) return;
  const k = posKey(ev);
  const rest = tr.snap.positions.filter((p) => posKey(p) !== k);
  if (/平/.test(ev.action)) tr.snap.positions = rest;
  else {
    const old = tr.snap.positions.find((p) => posKey(p) === k) ?? {};
    const merged = { ...old };
    for (const [key, v] of Object.entries(ev)) if (v != null && v !== "" && !["id", "at", "action"].includes(key)) merged[key] = v;
    tr.snap.positions = rest.concat([merged]);
  }
  tr.snap.at = ev.at;
  tr.live = null;
}

// ---------- 标记价（播报停了时自己算浮盈） ----------
const markCache = new Map(); // symbol -> { at, price }
async function markPrice(symbol) {
  const c = markCache.get(symbol);
  if (c && Date.now() - c.at < 20_000) return c.price;
  const srcs = [
    ["Binance", `https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${symbol}`, (j) => j.markPrice],
    ["Bybit", `https://api.bybit.com/v5/market/tickers?category=linear&symbol=${symbol}`, (j) => j.result?.list?.[0]?.markPrice],
  ];
  for (const [name, url, pick] of srcs) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const v = Number(pick(await r.json()));
      if (r.ok && v > 0) { const price = { value: v, src: name }; markCache.set(symbol, { at: Date.now(), price }); return price; }
    } catch { /* 换下一个源 */ }
  }
  return null;
}

/** 按标记价重算一个持仓：浮盈 = (标记 - 均价) × 数量 × 方向；保证金 = 数量 × 标记 ÷ 杠杆（全仓播报就是这么算的） */
function revalue(p, mark) {
  const float = (mark - p.entry) * p.qty * (p.long ? 1 : -1);
  const margin = p.lev ? (p.qty * mark) / p.lev : p.margin;
  return { ...p, price: mark, mark, margin, float, floatPct: margin ? (float / margin) * 100 : null };
}

async function refreshLive() {
  for (const tr of S.traders.values()) {
    const base = tr.snap?.positions ?? [];
    if (!base.length || Date.now() - tr.snap.at < SNAP_STALE_MS) { tr.live = null; continue; }
    const positions = [];
    let src = null;
    for (const p of base) {
      const m = p.qty && p.entry ? await markPrice(p.coin) : null;
      if (m) src = m.src;
      positions.push(m ? { ...revalue(p, m.value), est: true } : p);
    }
    if (!src) continue;
    const at = Date.now();
    tr.live = { at, src, positions, totals: { ...(tr.snap.totals ?? {}), float: positions.reduce((s, p) => s + (p.float ?? 0), 0), margin: positions.reduce((s, p) => s + (p.margin ?? 0), 0) } };
    if (!tr.series.length || at - tr.series.at(-1).t >= 55_000) {
      tr.series.push({ t: at, f: Object.fromEntries(positions.filter((p) => p.est).map((p) => [posKey(p), p.float])), est: true });
      if (tr.series.length > SERIES_KEEP) tr.series.splice(0, tr.series.length - SERIES_KEEP);
      save();
    }
  }
  emit("traders", tradersView());
}

/** 第一次认出播报群时往回翻 2000 条，补齐开平仓记录和浮盈曲线 */
async function backfill(chatId) {
  if (backfilling.has(chatId)) return;
  backfilling.add(chatId);
  try {
    let token = "";
    for (let i = 0; i < 40; i++) {
      const params = { container_id_type: "chat", container_id: chatId, sort_type: "ByCreateTimeDesc", page_size: "50", with_sender_name: "true" };
      if (token) params.page_token = token;
      const d = await lark.apiGet(S.bin, "/open-apis/im/v1/messages", params);
      for (const m of d?.items ?? []) {
        const msg = lark.renderMessage(m,chatId,S.auth.openId);
        if (chatId === EAGLE_CHAT) eagle.ingest(msg,m.deleted === true);
        if (!m.deleted && m.msg_type !== "system") recordTrade(chatId,msg,false);
      }
      if (!d?.has_more || !d.page_token) break;
      token = d.page_token;
    }
    S.traders.get(chatId).backfilled = true;
    save();
    emit("traders", tradersView());
    log("实盘播报已补齐：", chatName(chatId));
  } catch (e) {
    log("补齐实盘播报失败", chatName(chatId), e.message);
  } finally {
    backfilling.delete(chatId);
  }
}

async function pollChat(chatId, pageSize) {
  const err = S.chatErr.get(chatId);
  if (err && Date.now() < err.until) return [];
  let raw;
  try {
    raw = await lark.listMessages(S.bin, chatId, pageSize);
    S.chatErr.delete(chatId);
    if (chatId === EAGLE_CHAT) { eagleLastSync = Date.now(); eagleError = null; }
  } catch (e) {
    if (chatId === EAGLE_CHAT) eagleError = e.message;
    const backoff = e.kind === "rate-limit" ? 30_000 : e.kind === "not-found" || e.kind === "forbidden" ? 10 * 60_000 : 15_000;
    S.chatErr.set(chatId, { error: e.message, until: Date.now() + backoff });
    if (e.kind === "auth") throw e;
    return [];
  }
  const fresh = [];
  const signals = [];
  let traded = false;
  for (const m of raw) {
    let msg;
    if (chatId === EAGLE_CHAT) {
      msg = lark.renderMessage(m,chatId,S.auth.openId);
      eagle.ingest(msg,m.deleted === true);
      const entry = eagle.messages.get(msg.id);
      if (!m.deleted && entry?.kind === "signal") {
        msg.isEagleSignal = true;
        if (!S.seen.has(m.message_id)) signals.push(entry);
      }
    }
    if (m.deleted || S.seen.has(m.message_id)) continue;
    S.seen.add(m.message_id);
    if (m.msg_type === "system") continue; // 入群/改名之类，不上看板
    msg ??= lark.renderMessage(m, chatId, S.auth.openId);
    fresh.push(msg);
    if (recordTrade(chatId, msg, true)) { traded = true; continue; }
    for (const addr of extractAddresses(msg.text)) recordAddress(addr, msg);
    recordText(msg);
  }
  for (const entry of signals.sort((a,b)=>a.at-b.at)) {
    try { alerts.accept(entry); } catch { log("熬鹰提醒保存失败，请检查磁盘"); }
  }
  if (traded) emit("traders", tradersView());
  if (fresh.length) {
    const list = (S.msgs.get(chatId) ?? []).concat(fresh).sort((a, b) => b.ts - a.ts).slice(0, KEEP_PER_CHAT);
    S.msgs.set(chatId, list);
  }
  return fresh;
}

async function pool(items, n, fn) {
  const queue = items.slice();
  await Promise.all(Array.from({ length: Math.min(n, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift());
  }));
}

function withParents(list) {
  return list.map((m) => {
    if (!m.parentId) return m;
    const all = S.msgs.get(m.chatId) ?? [];
    const p = all.find((x) => x.id === m.parentId);
    return p ? { ...m, quote: `${p.sender}：${p.text || "[图片]"}`.slice(0, 120) } : m;
  });
}

async function loop() {
  await refreshAuth();
  log(S.auth.loggedIn ? `已登录飞书：${S.auth.user}` : "飞书未授权，请在页面上点「授权飞书」");
  for (;;) {
    if (!S.auth.loggedIn) {
      await sleep(3000);
      await refreshAuth();
      if (S.auth.loggedIn) emit("auth", authView());
      continue;
    }
    const t0 = Date.now();
    try {
      await ensureChats();
      const board = S.board.filter((id) => S.chats.some((c) => c.id === id));
      // 即使用户在界面中移除了熬鹰群，后台订阅也继续轮询。
      if (alerts.state.kinds.length && !board.includes(EAGLE_CHAT) && S.chats.some(c=>c.id===EAGLE_CHAT)) board.push(EAGLE_CHAT);
      await pool(board, 6, async (id) => {
        const fresh = await pollChat(id, BOARD_PAGE);
        if (fresh.length) emit("msgs", { chatId: id, items: withParents(fresh) });
      });
      if (Date.now() - S.lastTrader > TRADER_EVERY_MS) {
        S.lastTrader = Date.now();
        const tchats = [...S.traders.keys()].filter((id) => !board.includes(id) && S.chats.some((c) => c.id === id));
        await pool(tchats, 2, (id) => pollChat(id, 10).catch(() => []));
      }
      for (const [id, tr] of S.traders) if (!tr.backfilled) void backfill(id);
      if (Date.now() - S.lastLive > LIVE_EVERY_MS) {
        S.lastLive = Date.now();
        void refreshLive().catch((e) => log("标记价更新失败", e.message));
      }
      if (Date.now() - S.lastScan > SCAN_EVERY_MS) {
        S.lastScan = Date.now();
        const rest = S.chats.map((c) => c.id).filter((id) => !board.includes(id));
        void pool(rest, 3, (id) => pollChat(id, SCAN_PAGE).catch(() => [])).then(() => emit("radar", radarView()));
      }
      S.round = { n: S.round.n + 1, ms: Date.now() - t0, at: Date.now(), error: null };
    } catch (e) {
      S.round = { ...S.round, error: e.message, at: Date.now() };
      log("本轮出错：", e.message);
      if (e.kind === "auth") {
        await refreshAuth();
        if (!S.auth.loggedIn) emit("auth", authView());
      }
    }
    emit("status", statusView());
    await sleep(Math.max(1500, 4000 - (Date.now() - t0)));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 视图 ----------
function statusView() {
  const errors = {};
  for (const [id, e] of S.chatErr) errors[id] = e.error;
  return { round: S.round, errors, scanning: S.chats.length - S.board.length, pushEnabled, eagleEnabled:!!EAGLE_CHAT };
}

function radarView() {
  const tokens = [];
  for (const a of S.addrs.values()) {
    if (!a.info) continue;
    const chats = [...new Set(a.mentions.map((m) => m.chatId))];
    const price = a.info.priceUsd;
    tokens.push({
      addr: a.addr, symbol: a.info.symbol, chainId: a.info.chainId, image: a.info.image,
      mcap: a.info.mcap, liq: a.info.liq,
      chg: a.firstPrice && price ? price / a.firstPrice - 1 : null,
      calls: a.mentions.length, chats: chats.map((id) => ({ id, name: chatName(id) })),
      firstTs: a.firstTs, lastTs: a.mentions.at(-1)?.ts ?? a.firstTs,
    });
  }
  tokens.sort((x, y) => y.lastTs - x.lastTs);
  const texts = [];
  for (const t of S.texts.values()) {
    if (t.chats.size < 2) continue;
    texts.push({ text: t.text, count: t.count, firstTs: t.firstTs, chats: [...t.chats.keys()].map((id) => ({ id, name: chatName(id) })) });
  }
  texts.sort((x, y) => y.firstTs - x.firstTs);
  return { tokens: tokens.slice(0, 60), texts: texts.slice(0, 30) };
}

function tradersView() {
  return [...S.traders.entries()].map(([chatId, tr]) => {
    const lastOpen = (p) => tr.events.findLast((e) => posKey(e) === posKey(p) && /开|加/.test(e.action))?.at ?? null;
    const cur = tr.live ?? tr.snap;
    const positions = (cur?.positions ?? []).map((p) => ({ ...p, key: posKey(p), openedAt: lastOpen(p) }));
    const lastClose = tr.events.findLast((e) => /平/.test(e.action));
    return {
      chatId, name: tr.name, chatName: chatName(chatId),
      snapAt: tr.snap?.at ?? null, liveAt: tr.live?.at ?? null, liveSrc: tr.live?.src ?? null,
      totals: cur?.totals ?? null, positions,
      flatSince: !positions.length && lastClose ? lastClose.at : null,
      events: tr.events.slice(-30).reverse().map((e) => ({ ...e, key: posKey(e) })),
    };
  });
}

/** 一笔交易：给开仓或平仓事件 id，或给当前持仓的 key */
function tradeDetail(chatId, id, key) {
  const tr = S.traders.get(chatId);
  if (!tr) return null;
  let open = null, close = null;
  if (id) {
    const e = tr.events.find((x) => x.id === id);
    if (!e) return null;
    key = posKey(e);
    const openBefore = () => tr.events.findLast((x) => x.at <= e.at && posKey(x) === key && /开/.test(x.action)) ?? null;
    if (/平/.test(e.action)) { close = e; open = openBefore(); }
    else {
      open = /开/.test(e.action) ? e : openBefore() ?? e; // 加仓、调杠杆：归到它所属的那一笔
      close = tr.events.find((x) => x.at > e.at && posKey(x) === key && /平/.test(x.action)) ?? null;
    }
  } else open = tr.events.findLast((x) => posKey(x) === key && /开/.test(x.action)) ?? null;
  const cur = close ? null : (tr.live ?? tr.snap)?.positions.find((p) => posKey(p) === key) ?? null;
  const t1 = close?.at ?? tr.live?.at ?? tr.snap?.at ?? Date.now();
  const t0 = open?.at ?? t1 - 6 * 3600e3;
  const series = tr.series.filter((p) => p.t >= t0 - 60e3 && p.t <= t1 + 60e3 && p.f[key] != null).map((p) => ({ t: p.t, v: p.f[key], est: !!p.est }));
  if (open && (!series.length || series[0].t > open.at)) series.unshift({ t: open.at, v: open.float ?? 0 });
  if (close?.realized != null) series.push({ t: close.at, v: close.realized });
  const vals = series.map((p) => p.v);
  return {
    chatId, name: tr.name, chatName: chatName(chatId), key, open, close, cur, series,
    snapAt: tr.snap?.at ?? null, liveSrc: cur?.est ? tr.live?.src : null,
    maxUp: vals.length ? Math.max(...vals) : null, maxDown: vals.length ? Math.min(...vals) : null,
  };
}

async function tokenDetail(addr, range) {
  const a = S.addrs.get(addr);
  const info = await tokenInfo(addr, { maxAge: 20_000 });
  if (!info) return null;
  if (a) a.info = info;
  const series = await candles(info.chainId, info.pair, range);
  const callers = [];
  const seenSender = new Set();
  for (const m of a?.mentions ?? []) {
    const k = m.chatId + "|" + m.sender;
    if (seenSender.has(k)) continue;
    seenSender.add(k);
    callers.push(m);
  }
  return {
    addr, ...info,
    firstTs: a?.firstTs ?? null, firstPrice: a?.firstPrice ?? null,
    chg: a?.firstPrice && info.priceUsd ? info.priceUsd / a.firstPrice - 1 : null,
    calls: a?.mentions.length ?? 0,
    callers: callers.slice(0, 20),
    sources: (a?.mentions ?? []).slice(-12).reverse(),
    series,
  };
}

// ---------- HTTP ----------
const deadImages = new Map();
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
MIME[".webmanifest"] = "application/manifest+json";

function send(res, code, body) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  let s = "";
  for await (const c of req) { s += c; if (s.length > 1e6) throw new Error("body too large"); }
  return s ? JSON.parse(s) : {};
}

async function serveBoard(req, res, remote) {
  const host = req.headers.host;
  const secure = !!req.socket.encrypted;
  const allowedHosts = secure ? [`${mobile.httpsHost}:8443`] : remote ? [`${mobile.address}:${PORT}`] : [`127.0.0.1:${PORT}`, `localhost:${PORT}`];
  if (!allowedHosts.includes(host)) return send(res, 403, {error:"forbidden"});
  if (remote && req.socket.remoteAddress !== mobile.address && !mobile.devices.includes(req.socket.remoteAddress)) {
    return send(res, 403, {error:"此设备未获准访问"});
  }
  const origin = (secure ? "https://" : "http://") + host;
  if (req.headers.origin && req.headers.origin !== origin) return send(res, 403, {error:"forbidden"});
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;
  try {
    if (p.startsWith("/api/alerts/")) {
      const device = secure ? req.socket.remoteAddress : null;
      const describe = () => ({ ...alerts.info(device), secureUrl:secureUrl(), secure });
      if (p === "/api/alerts/status" && req.method === "GET") return send(res,200,describe());
      if (req.headers.origin !== origin || !/^application\/json\b/i.test(req.headers["content-type"] || "")) {
        return send(res,403,{error:"请从看板内操作"});
      }
      if (p === "/api/alerts/rules" && req.method === "PUT") {
        if (!alerts.setKinds((await readBody(req)).kinds)) return send(res,400,{error:"提醒类型无效"});
        return send(res,200,describe());
      }
      if (!secure || !mobile.devices.includes(device)) return send(res,403,{error:"请使用已授权 iPhone 的 HTTPS 看板"});
      if (!pushEnabled && req.method !== "DELETE") return send(res,403,{error:"此看板已停用推送"});
      if (p === "/api/alerts/subscription" && req.method === "PUT") {
        if (!alerts.subscribe(device,(await readBody(req)).subscription)) return send(res,400,{error:"无效的 Apple 推送订阅"});
        return send(res,200,describe());
      }
      if (p === "/api/alerts/subscription" && req.method === "DELETE") {
        const {subscriptionKey} = await readBody(req);
        if (!alerts.unsubscribe(device,subscriptionKey)) return send(res,409,{error:"订阅已变更，请重新打开提醒面板"});
        return send(res,200,describe());
      }
      if (p === "/api/alerts/test" && req.method === "POST") {
        const result=await alerts.test(device);
        if (result === "sent") return send(res,200,describe());
        return send(res, result === "wait" ? 429 : 400, {error:result === "wait" ? "请间隔 15 秒再测试" :
          result === "gone" ? "推送订阅已失效，请重新开启" : "Apple 推送暂未接收，请稍后重试"});
      }
      return send(res,404,{error:"not found"});
    }
    // 手机可以调整看板列，飞书授权只允许在 Mac 上操作。
    if (remote && req.method !== "GET" &&
        !(req.method === "PUT" && p === "/api/board" && req.headers.origin === origin)) {
      return send(res, 403, {error:"请在 Mac 上操作"});
    }

    if (p === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(`event: hello\ndata: {}\n\n`);
      clients.set(res, remote);
      const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
      req.on("close", () => { clearInterval(ping); clients.delete(res); });
      return;
    }
    if (p === "/api/auth" && req.method === "GET") return send(res, 200, authView(remote));
    if (p === "/api/login" && req.method === "POST") { void startLogin(); return send(res, 200, { ok: true }); }
    if (p === "/api/login/cancel" && req.method === "POST") { cancelLogin(); return send(res, 200, { ok: true }); }
    if (p === "/api/chats") {
      if (!S.auth.loggedIn) return send(res, 200, []);
      return send(res, 200, await ensureChats(url.searchParams.get("refresh") === "1"));
    }
    if (p === "/api/board" && req.method === "PUT") {
      const body = await readBody(req);
      if (!Array.isArray(body.board)) return send(res, 400, { error: "board 必须是数组" });
      const added = body.board.filter((id) => !S.board.includes(id));
      S.board = body.board.filter((x) => typeof x === "string").slice(0, 40);
      save();
      // 新上板的群立即拉一次，不等下一轮
      await pool(added, 4, (id) => pollChat(id, BOARD_PAGE).catch(() => []));
      return send(res, 200, { ok: true });
    }
    if (p === "/api/feed") {
      const chats = {};
      for (const id of S.board) chats[id] = withParents(S.msgs.get(id) ?? []);
      return send(res, 200, { board: S.board, chats, radar: radarView(), status: statusView(), auth: authView(remote), traders: tradersView() });
    }
    if (p === "/api/search") {
      const q = (url.searchParams.get("q") ?? "").trim();
      if (!q) return send(res, 200, { items: [], next: "" });
      const found = await lark.searchMessages(S.bin, q, url.searchParams.get("page") ?? "");
      const names = new Map(S.chats.map((c) => [c.id, c.name]));
      const items = found.items
        .map((m) => ({ ...lark.renderMessage(m, m.chat_id, S.auth.openId), chatName: names.get(m.chat_id) ?? "未知群" }))
        .sort((a, b) => b.ts - a.ts);
      return send(res, 200, { items, next: found.next });
    }
    if (p === "/api/context") {
      const chat = url.searchParams.get("chat") ?? "", ts = Number(url.searchParams.get("ts"));
      if (!/^oc_\w+$/.test(chat) || !ts) return send(res, 400, { error: "bad request" });
      const byId = new Map((await lark.listAround(S.bin, chat, ts)).filter((m) => m.msg_type !== "system").map((m) => [m.message_id, lark.renderMessage(m, chat, S.auth.openId)]));
      const items = [...byId.values()].sort((a, b) => b.ts - a.ts);
      for (const m of items) {
        const q = m.parentId && byId.get(m.parentId);
        if (q) m.quote = `${q.sender}：${q.text || "[图片]"}`.slice(0, 120);
      }
      return send(res, 200, { items });
    }
    if (p === "/api/eagle" && req.method === "GET") return send(res,200,eagleView());
    if (p === "/api/trade") {
      const d = tradeDetail(url.searchParams.get("chat") ?? "", url.searchParams.get("id"), url.searchParams.get("key"));
      return d ? send(res, 200, d) : send(res, 404, { error: "没找到这笔交易" });
    }
    if (p.startsWith("/api/token/")) {
      const addr = decodeURIComponent(p.slice("/api/token/".length));
      const d = await tokenDetail(addr, url.searchParams.get("range") || "24h");
      return d ? send(res, 200, d) : send(res, 404, { error: "没查到这个地址的交易对" });
    }
    if (p === "/api/image") {
      const msg = url.searchParams.get("msg") ?? "", key = url.searchParams.get("key") ?? "";
      if (!/^[\w-]+$/.test(msg) || !/^[\w-]+$/.test(key)) return send(res, 400, { error: "bad id" });
      const file = path.join(IMG_DIR, `${key}.img`);
      if (deadImages.has(key)) return send(res, 404, { error: deadImages.get(key) });
      if (!existsSync(file)) {
        try { await lark.downloadImage(S.bin, msg, key, file); } catch (e) {
          // 飞书已清掉的图（常见于转发卡片里的图）记下来，别每次刷新都再请求
          deadImages.set(key, e.message);
          try { unlinkSync(file); } catch { /* 没生成文件 */ }
          return send(res, 404, { error: e.message });
        }
      }
      res.writeHead(200, { "content-type": "image/*", "cache-control": "max-age=86400" });
      return createReadStream(file).pipe(res);
    }

    // 静态文件
    const rel = p === "/" ? "index.html" : decodeURIComponent(p.slice(1));
    if (remote && !["index.html","app.js","eagle.js","binance.js","alerts.js","style.css","sw.js","manifest.webmanifest","apple-touch-icon.png","icon-192.png","icon-512.png"].includes(rel)) return send(res, 404, {error:"not found"});
    const file = path.join(ROOT, "public", rel);
    if (!file.startsWith(path.join(ROOT, "public")) || !existsSync(file) || !statSync(file).isFile()) return send(res, 404, { error: "not found" });
    res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    createReadStream(file).pipe(res);
  } catch (e) {
    log("请求出错", p, e.message);
    if (!res.headersSent) send(res, 500, { error: e.message });
  }
}

// 登录或唤醒后，Tailscale 的虚拟网卡可能稍晚出现。始终只监听配置的私网地址。
function watchMobile() {
  if (!mobile || !isIPv4(mobile.address) || !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(mobile.address) ||
      !Array.isArray(mobile.devices)) return;
  let phone = null, lastError = null;
  function reconcile() {
    const online = Object.values(networkInterfaces()).some(list => list?.some(i => i.address === mobile.address));
    if (!online) {
      if (phone) {
        phone.close();
        phone.closeAllConnections();
        phone = null;
      }
      if (lastError !== "offline") log("等待 Tailscale 连接，电脑端仍可使用");
      lastError = "offline";
      return;
    }
    if (phone) return;
    const next = http.createServer((req, res) => serveBoard(req, res, true));
    phone = next;
    next.on("error", e => {
      if (phone !== next) return;
      if (lastError !== e.code) log("手机端监听失败，将自动重试", e.code);
      lastError = e.code;
      next.close();
      phone = null;
    });
    next.listen(PORT, mobile.address, () => {
      lastError = null;
      log(`手机看板 http://${mobile.address}:${PORT}`);
    });
  }
  reconcile();
  setInterval(reconcile, 10_000).unref();
}

const server = http.createServer((req, res) => serveBoard(req, res, false));
server.listen(PORT, "127.0.0.1", () => {
  if (process.env.FEISHU_BOARD_BACKGROUND === "1") {
    writeFileSync(path.join(DATA, "server.pid"), process.pid + "\n", { mode: 0o600 });
  }
  if (process.env.FEISHU_BOARD_HTTPS_ONLY !== "1") watchMobile();
  secureUrl = privateHttps(DATA,mobile,(req,res)=>serveBoard(req,res,true));
  if (pushEnabled) setInterval(()=>void alerts.drain(),5000).unref();
  const url = `http://127.0.0.1:${PORT}`;
  log(`飞书群看板已启动：${url}`);
  if (!process.argv.includes("--no-open")) openBrowser(url);
  void loop();
});
