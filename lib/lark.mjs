// lark-cli 子进程封装：只读（GET）+ 设备码登录。
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const BIN = process.platform === "win32" ? "lark-cli.exe" : "lark-cli";
export const SCOPES = "im:chat:read im:message:readonly im:message.group_msg:get_as_user im:resource search:message";

export class LarkError extends Error {
  constructor(message, kind) {
    super(message);
    this.kind = kind;
  }
}

/** 找 lark-cli：环境变量 > 项目 bin/ > PATH */
export function findCli(root) {
  const cands = [];
  if (process.env.FEISHU_BOARD_LARK_CLI) cands.push(process.env.FEISHU_BOARD_LARK_CLI);
  cands.push(path.join(root, "bin", BIN));
  for (const d of (process.env.PATH ?? "").split(path.delimiter)) if (d) cands.push(path.join(d, BIN));
  return cands.find((c) => existsSync(c)) ?? null;
}

/** 去掉 Agent 工作区信号（否则 lark-cli 进 Agent 模式报 not bound），飞书域名直连不走代理 */
export function larkEnv() {
  const out = {};
  const noProxy = [];
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(OPENCLAW_|HERMES_|LARK_CHANNEL)/i.test(k)) continue;
    if (/^no_proxy$/i.test(k)) { if (v) noProxy.push(v); continue; }
    out[k] = v;
  }
  out.NO_PROXY = [...noProxy, "feishu.cn", "larksuite.com"].join(",");
  out.NO_COLOR = "1";
  return out;
}

export function run(bin, args, { timeout = 30_000, onStderr, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], env: larkEnv(), windowsHide: true });
    onSpawn?.(child);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; onStderr?.(d); });
    const timer = setTimeout(() => child.kill(), timeout);
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
  });
}

function envelope(stdout, stderr) {
  for (const s of [stdout, stderr]) {
    const t = s.trim();
    const i = t.indexOf("{");
    if (i < 0) continue;
    try {
      const j = JSON.parse(t.slice(i));
      if (j && typeof j === "object") return j;
    } catch { /* 不是 JSON */ }
  }
  return null;
}

function classify(err) {
  const msg = String(err?.message ?? "飞书接口调用失败").slice(0, 300);
  const code = err?.code;
  if (err?.type === "auth" || /user_access_token|not logged in|login|authoriz|token (?:expired|invalid)|refresh token/i.test(msg))
    return new LarkError(`飞书授权失效：${msg}`, "auth");
  if (code === 99991400 || code === 11232 || /frequency|rate limit|too many/i.test(msg)) return new LarkError(`飞书接口限流：${msg}`, "rate-limit");
  if (/permission|scope|forbidden|not authorized/i.test(msg)) return new LarkError(`飞书权限不足：${msg}`, "forbidden");
  if (code === 230002 || code === 230001 || code === 231203) return new LarkError(`群不可读：${msg}`, "not-found");
  if (err?.type === "network") return new LarkError(`飞书网络错误：${msg}`, "network");
  return new LarkError(`飞书接口错误：${msg}`, "api");
}

/** 全部群里按关键词搜（飞书服务端搜，含没上板的群和历史消息） */
export async function searchMessages(bin, query, pageToken) {
  const params = { page_size: "30" };
  if (pageToken) params.page_token = pageToken;
  const found = await apiGet(bin, "/open-apis/im/v1/messages/search", params, ["--data", JSON.stringify({ query, filter: { chat_type: "group" } })], "POST");
  const ids = (found?.items ?? []).map((x) => x.meta_data?.message_id ?? x.message_id ?? x.id).filter(Boolean);
  // 搜索只给消息 ID，正文要再批量取一次
  const full = ids.length ? await apiGet(bin, "/open-apis/im/v1/messages/mget", { message_ids: ids, with_sender_name: "true" }) : null;
  return { items: full?.items ?? [], next: found?.has_more ? found.page_token : "" };
}

/** 某条消息前后的记录：往前（含自己）和往后各取 20 条。飞书的时间参数按秒算 */
export async function listAround(bin, chatId, ts) {
  const sec = Math.floor(ts / 1000);
  const base = { container_id_type: "chat", container_id: chatId, page_size: "20", with_sender_name: "true" };
  const [before, after] = await Promise.all([
    apiGet(bin, "/open-apis/im/v1/messages", { ...base, sort_type: "ByCreateTimeDesc", end_time: String(sec + 1) }),
    apiGet(bin, "/open-apis/im/v1/messages", { ...base, sort_type: "ByCreateTimeAsc", start_time: String(sec) }),
  ]);
  return [...(before?.items ?? []), ...(after?.items ?? [])];
}

export async function apiGet(bin, apiPath, params, extra = [], method = "GET") {
  const args = ["api", method, apiPath, "--as", "user", "--format", "json", "--params", JSON.stringify(params), ...extra];
  const r = await run(bin, args);
  const env = envelope(r.stdout, r.stderr);
  if (env?.ok === false) throw classify(env.error);
  if (env?.ok === true) return env.data;
  if (r.code === 0 && extra.includes("-o")) return null;
  throw new LarkError(`lark-cli 输出无法解析：${(r.stderr || r.stdout).trim().slice(-200)}`, "cli");
}

export async function listChats(bin) {
  const out = [];
  let token = "";
  for (let i = 0; i < 30; i++) {
    const params = { page_size: "100", sort_type: "ByActiveTimeDesc" };
    if (token) params.page_token = token;
    const data = await apiGet(bin, "/open-apis/im/v1/chats", params);
    for (const c of data?.items ?? []) if (c.chat_id) out.push({ id: c.chat_id, name: c.name || c.chat_id });
    if (!data?.has_more || !data.page_token || data.page_token === token) break;
    token = data.page_token;
  }
  return out;
}

export async function listMessages(bin, chatId, pageSize = 50) {
  const data = await apiGet(bin, "/open-apis/im/v1/messages", {
    container_id_type: "chat",
    container_id: chatId,
    sort_type: "ByCreateTimeDesc",
    page_size: String(pageSize),
    with_sender_name: "true",
  });
  return data?.items ?? [];
}

export async function downloadImage(bin, messageId, key, outFile) {
  await apiGet(bin, `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}`, { type: "image" }, ["-o", outFile]);
}

export async function authStatus(bin) {
  if (!bin) return { cli: false, app: false, loggedIn: false, user: null, openId: null, error: "未找到 lark-cli" };
  const r = await run(bin, ["auth", "status", "--json"], { timeout: 15_000 });
  const j = envelope(r.stdout, r.stderr);
  if (!j || j.ok === false) return { cli: true, app: false, loggedIn: false, user: null, openId: null, error: j?.error?.message ?? "lark-cli auth status 失败" };
  const u = j.identities?.user ?? {};
  const app = !!j.appId && j.identities?.bot?.status !== "not_configured";
  return {
    cli: true, app,
    loggedIn: app && (u.available === true || u.status === "ready" || u.status === "needs_refresh"),
    user: u.userName ?? null, openId: u.openId ?? null, error: null,
  };
}

// ---------- 消息内容 ----------

const STRUCT = new Set("tag style image_key file_key user_id id key schema type size color mode width height align template icon img_key element_id scale_type preview transparent wide_screen_mode enable_forward update_multi language behavior version config android_url ios_url pc_url".split(" "));
const PLACEHOLDER = { image: "[图片]", file: "[文件]", audio: "[语音]", media: "[视频]", sticker: "[表情]", share_chat: "[群名片]", share_user: "[个人名片]", location: "[位置]", merge_forward: "[合并转发]", system: "[系统消息]", hongbao: "[红包]", vote: "[投票]" };

function walk(node, out, imgs, depth) {
  if (depth > 12 || node == null) return;
  if (typeof node === "string") { if (node.trim()) out.push(node.trim()); return; }
  if (typeof node !== "object") return;
  if (Array.isArray(node)) { for (const n of node) walk(n, out, imgs, depth + 1); return; }
  switch (node.tag) {
    case "at": out.push(`@${node.user_name || node.user_id || ""}`); return;
    case "img": if (node.image_key) imgs.push(node.image_key); return;
    case "media": out.push("[视频]"); return;
    case "emotion": case "hr": return;
    case "a": case "link": {
      const text = typeof node.text === "string" ? node.text.trim() : "";
      const href = node.href || node.url || "";
      if (text) out.push(text);
      if (href && href !== text) out.push(href);
      return;
    }
  }
  for (const [k, v] of Object.entries(node)) {
    if (STRUCT.has(k)) continue;
    if (k === "content_v2" && "content" in node) continue;
    walk(v, out, imgs, depth + 1);
  }
}

/** post 富文本：content 是「段落数组」，每段是一串元素。段内原样拼接（保留元素自带的 \n），段与段之间换行 */
function renderPost(o, images) {
  const lines = [];
  if (typeof o?.title === "string" && o.title.trim()) lines.push(o.title.trim());
  for (const para of Array.isArray(o?.content) ? o.content : []) {
    let line = "";
    for (const el of Array.isArray(para) ? para : [para]) {
      if (!el || typeof el !== "object") continue;
      switch (el.tag) {
        case "text": case "md": case "code_block": line += el.text ?? ""; break;
        case "a": { const t = (el.text ?? "").trim(), h = el.href ?? ""; line += t && h && t !== h ? `${t} ${h}` : t || h; break; }
        case "at": line += `@${el.user_name || el.user_id || ""}`; break;
        case "img": if (el.image_key) images.push(el.image_key); break;
        case "media": line += "[视频]"; break;
        case "emotion": break;
        case "hr": line += "\n"; break;
        default: { const parts = []; walk(el, parts, images, 0); line += parts.join(" "); }
      }
    }
    lines.push(line.replace(/\s+$/, ""));
  }
  return lines.join("\n");
}

const RELAY =/^(?:【([^】\n]{1,32})】|([^\n:：「」【】]{1,32}))[:：]\n/;

/** 原始消息 → 页面用的扁平结构 */
export function renderMessage(m, chatId, myOpenId) {
  const type = m.msg_type;
  const isApp = m.sender?.sender_type === "app";
  let sender = m.sender?.sender_name?.trim() || m.sender?.name?.trim() || "";
  let text = "";
  const images = [];
  if (m.deleted) text = "[已撤回]";
  else if (type === "image") {
    try { const k = JSON.parse(m.body?.content ?? "{}").image_key; if (k) images.push(k); } catch { /* ignore */ }
  } else if (type === "text" || type === "post" || type === "interactive") {
    let parsed;
    try { parsed = JSON.parse(m.body?.content ?? ""); } catch { parsed = m.body?.content ?? ""; }
    const out = [];
    if (type === "text") {
      let t = typeof parsed?.text === "string" ? parsed.text : String(parsed);
      const r = isApp ? RELAY.exec(t) : null;
      if (r) { sender = (r[1] ?? r[2]).trim(); t = t.slice(r[0].length); }
      out.push(t);
    } else if (type === "post") {
      let o = parsed;
      if (o && typeof o === "object" && !("content" in o) && !("title" in o)) o = Object.values(o)[0];
      out.push(renderPost(o, images));
    } else {
      // 卡片里的图用户身份下载不了（飞书返回 Resource Has Been Deleted），不收
      walk(parsed, out, [], 0);
    }
    text = out.join(type === "interactive" ? " " : "").trim();
    for (const men of m.mentions ?? []) if (men.key) text = text.split(men.key).join(`@${men.name || ""}`);
    // 用户身份读卡片时飞书塞进来的降级提示；转发机器人把表情写成 [u+1F525]
    text = text.replace(/请升级至最新版本客户端，?以查看内容/g, "")
      .replace(/\[u\+([0-9a-f]{4,6})\]/gi, (s, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return s; } })
      .replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
    if (!text && type === "interactive") text = "[卡片]";
  } else text = PLACEHOLDER[type] ?? `[${type}]`;

  const mentionsMe = (m.mentions ?? []).some((x) => (myOpenId && x.id === myOpenId) || x.key === "@_all");
  return {
    id: m.message_id,
    chatId,
    ts: Number(m.create_time) || 0,
    sender: sender || (type === "system" ? "系统" : isApp ? "机器人" : "?"),
    bot: isApp,
    text,
    images,
    parentId: m.parent_id || null,
    mention: mentionsMe,
  };
}
