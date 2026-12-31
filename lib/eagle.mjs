import {existsSync, readFileSync, writeFileSync, renameSync} from "node:fs";
import {parseTrade} from "./trader.mjs";

export function parseEagleMessage(msg) {
  const lines = msg.text.split(/\r?\n/).map(line => line.trim());
  const start = lines.findIndex(line => /^熬鹰(当前全部持仓|交易信号)$/.test(line));
  if (start < 0) return null;
  const prefix = lines.slice(0,start).filter(Boolean);
  if (prefix.some(line => !/^<@&?\d+>?$/.test(line) && !/^✏️|^原消息[:：]/.test(line))) return null;
  const repeat = lines.indexOf(lines[start],start+1);
  const end = lines.findIndex((line,index) => index > start && /^更新时间[:：]/.test(line));
  const text = lines.slice(start, end >= 0 ? end+1 : repeat >= 0 ? repeat : lines.length).join("\n");
  // Preserve the original text while expanding the feed's compact decimal notation.
  const normalized = text.replace(/0\.0\{(\d{1,2})\}(\d+)/g,(_,zeros,digits) => "0."+"0".repeat(Number(zeros))+digits);
  const parsed = parseTrade(normalized,msg.ts);
  if (!parsed || !Number.isFinite(parsed.at)) return null;
  const count = parsed.kind === "snapshot" ? Number(text.match(/^持仓数量[:：]\s*(\d+)\s*$/m)?.[1] ?? NaN) : null;
  return {...parsed,count,complete:parsed.kind !== "snapshot" || Number.isInteger(count) && count === parsed.positions.length,
    id:msg.id, receivedAt:msg.ts, text};
}

export class EagleArchive {
  constructor(file) {
    this.file = file;
    const saved = existsSync(file) ? JSON.parse(readFileSync(file,"utf8")) : [];
    this.messages = new Map(saved.map(m => parseEagleMessage({id:m.id,text:m.text,ts:m.receivedAt})).filter(Boolean).map(m => [m.id,m]));
    this.timer = null;
  }
  ingest(msg, deleted = false) {
    const old = this.messages.get(msg.id);
    const parsed = deleted ? null : parseEagleMessage(msg);
    if (!parsed && !old) return false;
    if (JSON.stringify(old) === JSON.stringify(parsed)) return false;
    if (parsed) this.messages.set(msg.id,parsed);
    else this.messages.delete(msg.id);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(),1000);
    return true;
  }
  flush() {
    clearTimeout(this.timer);
    writeFileSync(this.file+".tmp",JSON.stringify([...this.messages.values()]),{mode:0o600});
    renameSync(this.file+".tmp",this.file);
  }
  view() {
    const messages = [...this.messages.values()].sort((a,b) => b.at-a.at || b.receivedAt-a.receivedAt || b.id.localeCompare(a.id));
    const seen = new Set();
    const reports = messages.filter(m => {
      if (m.kind !== "snapshot" || seen.has(m.text)) return false;
      seen.add(m.text);
      return true;
    }).slice(0,20);
    return {reports, signals:messages.filter(m => m.kind === "signal").slice(0,100), total:this.messages.size};
  }
}
