import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { generateVAPIDKeys, sendNotification } from "web-push";

const defaults = ["open","reduce","close"];
const labels = { open:"开仓", reduce:"减仓", close:"平仓", add:"加仓", leverage:"调杠杆" };
const ageLimit = 5 * 60_000;
const time = new Intl.DateTimeFormat("zh-CN",{hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23",timeZone:"Asia/Shanghai"});
const amount = n => n.toLocaleString("zh-CN",{maximumFractionDigits:8});

function signalAlert(signal) {
  if (signal?.kind !== "signal" || !signal.id || !signal.pos?.coin) return null;
  const action = signal.action || "";
  const kind = /^减仓/.test(action) ? "reduce" : /^加仓/.test(action) ? "add" :
    /^(?:新开仓|开仓)/.test(action) ? "open" : /^平仓/.test(action) ? "close" :
    /^(?:持仓更新.*杠杆|调整?杠杆)/.test(action) ? "leverage" : null;
  if (!kind) return null;
  const p = signal.pos;
  const coin = p.coin.slice(0,30);
  const title = `熬鹰${labels[kind]} · ${coin} ${p.long ? "做多" : "做空"}`;
  const parts = [];
  if (kind === "leverage") parts.push(action.slice(0,42));
  else if (Number.isFinite(p.qty)) {
    const prior = ["reduce","add"].includes(kind) && Number.isFinite(p.prevQty) ? amount(p.prevQty)+" → " : "";
    parts.push(`${prior}${amount(p.qty)} ${(p.unit || "").slice(0,12)}`.trim());
  }
  if (Number.isFinite(p.price)) parts.push(`报告价 ${amount(p.price)}`);
  else if (Number.isFinite(p.entry)) parts.push(`开仓均价 ${amount(p.entry)}`);
  parts.push(time.format(signal.at)+" 北京时间");
  const fingerprint = JSON.stringify([kind,signal.at,coin,p.long,p.qty,p.prevQty,p.lev,p.price,p.entry]);
  return {id:signal.id, at:signal.at, kind, title, body:parts.join(" · "),fingerprint};
}

function validSubscription(sub) {
  if (!sub?.endpoint || typeof sub.endpoint !== "string" || sub.endpoint.length > 2048) return false;
  try {
    const u = new URL(sub.endpoint);
    const key = (name,length) => typeof sub.keys?.[name] === "string" &&
      /^[a-zA-Z0-9_-]+={0,2}$/.test(sub.keys[name]) && Buffer.from(sub.keys[name],"base64url").length === length;
    return u.protocol === "https:" && !u.username && !u.password && !u.port && !u.hash &&
      /^([a-z0-9-]+\.)+push\.apple\.com$/.test(u.hostname) && u.pathname.length > 1 &&
      key("p256dh",65) && key("auth",16);
  } catch { return false; }
}

class EagleAlerts {
  constructor({file, host, emit, pushEnabled=true, sendPush=sendNotification, now=Date.now}) {
    this.file = file;
    this.pushEnabled = pushEnabled;
    this.host = host;
    this.emit = emit;
    this.now = now;
    this.sendPush = sendPush;
    this.running = false;
    this.state = existsSync(file) ? JSON.parse(readFileSync(file,"utf8")) : {
      since:now(), kinds:defaults, keys:generateVAPIDKeys(), devices:{}, seen:[], queue:[], recent:[]
    };
    if (!pushEnabled) this.state.queue = [];
    this.save();
  }
  save() {
    writeFileSync(this.file+".tmp",JSON.stringify(this.state),{mode:0o600});
    renameSync(this.file+".tmp",this.file);
  }
  info(device) {
    const {kinds,keys,recent,devices} = this.state;
    const d = this.pushEnabled ? devices[device] : undefined;
    // 同一台手机可以添加多个主屏幕图标。仅用当前订阅的公钥区分安装，不返回推送地址。
    return {kinds, recent, pushEnabled:this.pushEnabled, publicKey:keys.publicKey, subscribed:!!d, subscriptionKey:d?.sub.keys.p256dh ?? null,
      lastSent:d?.sent || null, failed:!!d?.failed};
  }
  setKinds(selected) {
    if (!Array.isArray(selected) || !selected.every(k=>typeof k==="string" && Object.hasOwn(labels,k))) return false;
    this.state.kinds = [...new Set(selected)];
    this.state.queue = this.state.queue.filter(x=>selected.includes(x.alert.kind));
    this.save();
    this.emit("eagle-rules",{kinds:this.state.kinds});
    return true;
  }
  subscribe(device,sub) {
    if (!this.pushEnabled || !validSubscription(sub)) return false;
    const old = this.state.devices[device];
    if (old?.sub.endpoint !== sub.endpoint || old.sub.keys.p256dh !== sub.keys.p256dh) {
      this.state.queue = this.state.queue.filter(x=>x.device!==device);
      this.state.devices[device] = {sub:{endpoint:sub.endpoint,keys:{p256dh:sub.keys.p256dh,auth:sub.keys.auth}},since:this.now()};
      this.save();
    }
    return true;
  }
  unsubscribe(device,subscriptionKey) {
    if (!subscriptionKey || this.state.devices[device]?.sub.keys.p256dh !== subscriptionKey) return false;
    this.forget(device);
    return true;
  }
  forget(device) {
    delete this.state.devices[device];
    this.state.queue = this.state.queue.filter(x=>x.device!==device);
    this.save();
  }
  // 轮询取回的同一条信号可能被编辑、重复转发或在重启时重读。
  accept(signal) {
    const now = this.now(), s = this.state;
    if (!signal || ![signal.at,signal.receivedAt].every(t=>Number.isFinite(t) && t>=now-ageLimit && t<=now+60_000) ||
        signal.receivedAt < s.since) return;
    const event = signalAlert(signal);
    if (!event) return;
    const {fingerprint,...alert} = event;
    if (s.seen.some(x=>x.id===alert.id || x.fingerprint===fingerprint)) return;
    s.seen = [{id:alert.id, fingerprint}, ...s.seen].slice(0,500);
    if (!s.kinds.includes(alert.kind)) { this.save(); return; }
    s.recent = [alert,...s.recent].sort((a,b)=>b.at-a.at).slice(0,30);
    for (const [device,d] of Object.entries(s.devices)) {
      if (this.pushEnabled && signal.receivedAt>=d.since) s.queue.push({device,alert,tries:0,next:now});
    }
    this.save();
    this.emit("eagle-alert",alert);
    void this.drain();
  }
  async deliver(device,alert) {
    const d = this.state.devices[device];
    if (!this.pushEnabled || !d || !this.host || !validSubscription(d.sub)) return "gone";
    try {
      const ttl = Math.max(1, Math.ceil((alert.at+ageLimit-this.now())/1000));
      await this.sendPush(d.sub,JSON.stringify(alert),{
        TTL:ttl, urgency:"high", timeout:10000,
        vapidDetails:{subject:`https://${this.host}:8443/`,...this.state.keys}
      });
      d.sent = this.now();
      d.failed = false;
      return "sent";
    } catch(e) {
      if (this.state.devices[device] !== d) return "gone";
      if ([404,410].includes(e.statusCode)) { this.forget(device); return "gone"; }
      d.failed = true;
      return !e.statusCode || e.statusCode===429 || e.statusCode>=500 ? "retry" : "failed";
    }
  }
  async test(device) {
    const d = this.state.devices[device];
    if (!this.pushEnabled || !d) return "gone";
    if (this.now()-(d.tested || 0)<15_000) return "wait";
    d.tested=this.now();
    const result = await this.deliver(device,{id:"test",kind:"test",at:this.now(),title:"熬鹰提醒测试",body:"推送连接正常。这是测试通知，不是交易信号。"});
    this.save();
    return result;
  }
  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      for (const item of [...this.state.queue]) {
        if (!this.state.queue.includes(item)) continue;
        const expired = this.now()-item.alert.at>=ageLimit;
        if (item.next>this.now() && !expired) continue;
        const outcome = expired ? "expired" : await this.deliver(item.device,item.alert);
        if (outcome === "retry" && item.tries<4) {
          item.next=this.now()+[5000,15000,30000,60000][item.tries++];
        } else this.state.queue = this.state.queue.filter(x=>x!==item);
        this.save();
      }
    } catch { console.error("提醒队列保存失败，请检查数据目录"); }
    finally { this.running = false; }
  }
}

export { EagleAlerts, signalAlert };
