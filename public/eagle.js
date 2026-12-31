import { phoneLayout, eagleEnabled } from "./app.js";
import { watchMarks } from "./binance.js";
const $ = selector => document.querySelector(selector);
const esc = value => String(value ?? "").replace(/[&<>"']/g,c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const number = value => value == null ? "—" : Number(value).toLocaleString("zh-CN",{maximumFractionDigits:8});
const time = value => new Date(value).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false}) + " 北京时间";
const enabled = await eagleEnabled;
document.body.classList.toggle("board-only", !enabled);
const pages = enabled ? ["board","eagle-positions","eagle-trades"] : ["board"];
const firstPage = enabled && phoneLayout.matches ? "eagle-positions" : "board";
let page = firstPage, data = null, busy = false, rendered = "";
try { page = localStorage.getItem("feishu-board-page") || page; } catch {}
if (!pages.includes(page)) page = firstPage;

function original(item) {
  return '<details class="e-original" data-key="original-'+esc(item.id)+'"><summary>报告原文'+(phoneLayout.matches ? chevron : "")+'</summary><pre>'+esc(item.text)+'</pre><p class="muted">飞书消息时间 '+esc(time(item.receivedAt))+'</p></details>';
}

const beijing = new Intl.DateTimeFormat("zh-CN", {
  timeZone:"Asia/Shanghai", year:"numeric", month:"2-digit", day:"2-digit",
  hour:"2-digit", minute:"2-digit", second:"2-digit", hourCycle:"h23"
});
const stamp = at => beijing.format(at);
const signed = value => (value > 0 ? "+" : "") + number(value);
const tone = value => value < 0 ? "negative" : value > 0 ? "positive" : "";
const direction = p => `<span class="e-direction ${p.long ? "positive" : "negative"}">${p.long ? "做多" : "做空"}</span>`;
const instrument = p => `<strong class="e-symbol">${esc(p.coin).replace(/USDT$/, "<small>USDT</small>")}</strong>`;
const metric = (label, value, color = "") =>
  `<div><dt>${esc(label)}</dt><dd class="${color}">${esc(value)}</dd></div>`;
const chevron = '<svg aria-hidden="true" class="chevron" viewBox="0 0 20 20"><path d="m5 8 5 5 5-5"/></svg>';

// 行情只更新可见持仓的估值。原始报告、历史记录和实盘信号保持原样。
const pnlFormat = new Intl.NumberFormat("zh-CN",{minimumFractionDigits:2,maximumFractionDigits:2,signDisplay:"exceptZero"});
const quoteClock = new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});
const coinSymbol = p => p.coin.toUpperCase();
const quoteField = (label,key) => `<div><dt>${label}</dt><dd data-quote="${key}">—</dd></div>`;
const quoteStatus = '<span class="e-market-status">正在连接币安行情</span>';
const quoteNote = "按报告仓位和币安标记价估算浮盈，收益率以报告保证金为基数。杠杆、强平价和已实现盈亏来自报告。";
let feed = null;

function quotePosition(p, mark) {
  if (!Number.isFinite(mark?.price) || mark.price <= 0 || !Number.isFinite(mark.time)) return null;
  const {price,time} = mark;
  let pnl=null, pct=null;
  if (Number.isFinite(p.qty) && p.qty !== 0 && Number.isFinite(p.entry) && p.entry > 0 && typeof p.long === "boolean") {
    pnl = (price-p.entry) * Math.abs(p.qty) * (p.long ? 1 : -1);
    if (Number.isFinite(p.margin) && p.margin > 0) pct=pnl/p.margin*100;
  }
  return {price,time,pnl,pct};
}

function setQuote(el, text, sign) {
  if (el.textContent !== text) el.textContent = text;
  if (sign !== undefined) el.className = tone(sign);
}

function drawQuotes() {
  const report=data?.reports[0];
  if (page !== "eagle-positions" || !report?.complete || !report.count) return;
  const cards=$("#eagleContent").querySelectorAll("[data-holding]");
  const marks=feed?.marks;
  let quoted=0, oldest=Infinity, total=0;
  report.positions.forEach((p,i)=>{
    const live=quotePosition(p,marks?.get(coinSymbol(p)));
    const field = key => cards[i].querySelector(`[data-quote="${key}"]`);
    if (live) {
      quoted++;
      oldest = Math.min(oldest,live.time);
    }
    const price = field("price");
    // 大额币价在手机上显示到分，计算用未舍入的标记价。
    const shown = live && live.price>=1000 ? live.price.toLocaleString("zh-CN",{maximumFractionDigits:2}) : number(live?.price);
    const unit = phoneLayout.matches ? "" : " USDT";
    setQuote(price,live ? shown+unit : "—");
    price.title = live ? number(live.price)+" USDT" : "";
    const pnl=live?.pnl ?? null, pct=live?.pct ?? null;
    setQuote(field("pnl"),pnl == null ? "—" : pnlFormat.format(pnl)+unit,pnl);
    setQuote(field("pct"),pct == null ? "—" : pnlFormat.format(pct)+"%",pct);
    setQuote(field("time"),live ? quoteClock.format(live.time) : "—");
    total = pnl == null || total == null ? null : total+pnl;
  });
  setQuote($(".e-total"), total == null ? "—" : pnlFormat.format(total));
  const status=$(".e-market-status");
  const summary = !marks ? "正在连接币安行情" : !quoted ? "币安行情暂不可用" :
    quoted < report.count ? `币安行情仅更新 ${quoted}/${report.count} 个仓位` :
    total == null ? "持仓信息不足，无法合计" : "币安行情 · "+quoteClock.format(oldest);
  setQuote(status,summary);
  status.classList.toggle("unavailable",!!marks && total == null);
}

function syncQuotes() {
  const latest=data?.reports[0];
  const positions=page==="eagle-positions" && !document.hidden && latest?.complete ? latest.positions : [];
  const symbols=[...new Set(positions.map(coinSymbol))].sort();
  const key=symbols.join(",");
  if (feed?.key !== key) {
    const previous=feed;
    feed=null;
    previous?.stop();
    if (symbols.length) {
      const active=feed={key,marks:null};
      active.stop=watchMarks(symbols,marks=>{
        if (feed !== active) return;
        active.marks=marks;
        drawQuotes();
      });
    }
  }
  drawQuotes();
}

function phonePosition(p, index, reportId) {
  const contract = [p.kind, p.mode, p.lev == null ? "" : number(p.lev)+"×"].filter(Boolean).join(" · ");
  return `<article class="e-position" data-holding>
    <div class="e-row">
      <div><div class="e-pair">${instrument(p)}${direction(p)}</div><div class="e-meta">${esc(contract)}</div></div>
      <div class="e-return"><span>浮动盈亏</span><strong data-quote="pnl">—</strong></div>
    </div>
    <dl class="e-metrics">
      ${metric("持仓量 "+(p.unit || ""), number(p.qty))}
      ${metric("开仓均价", number(p.entry))}
      ${quoteField("实时标记价","price")}
    </dl>
    <details data-key="position-${esc(reportId)}-${index}">
      <summary><span class="when-closed">更多数据</span><span class="when-open">收起数据</span>${chevron}</summary>
      <dl class="e-metrics extras">
        ${metric("报告保证金", number(p.margin))}
        ${metric("实际杠杆", p.realLev == null ? "—" : number(p.realLev)+"×")}
        ${metric("强平价格", number(p.liq))}
        ${metric("已实现盈亏",signed(p.realized),tone(p.realized))}
        ${quoteField("浮动收益率","pct")}
        ${quoteField("行情时间","time")}
      </dl>
      <p class="muted">${quoteNote}</p>
    </details>
  </article>`;
}

function phoneReport(latest) {
  const t = latest.totals ?? {};
  const timestamp = `<div class="e-report-time">报告时间 · ${esc(stamp(latest.at))} 北京时间</div>`;
  if (!latest.complete)
    return `${timestamp}<p class="negative">本次报告的仓位明细不完整，请核对原文。</p>`;
  const overview = `<section class="e-overview" aria-label="最新持仓报告">
    <div class="e-row"><span>总浮动盈亏 <small>USDT</small></span><b>${latest.count ? latest.count+" 个仓位" : "当前空仓"}</b></div>
    <strong class="e-total">${latest.count ? "—" : "0.00"}</strong>
    <dl>${metric("报告保证金",number(t.margin))}${metric("已实现盈亏",signed(t.realized))}</dl>
    ${timestamp}
  </section>`;
  return overview + (latest.count ? `<div class="e-row e-section"><h2>持仓明细</h2>${quoteStatus}</div>
    <div class="e-positions">${latest.positions.map((p,i)=>phonePosition(p,i,latest.id)).join("")}</div>` : "");
}

function phoneTrades(signals) {
  if (!signals.length) return "<p>尚未收到交易信号。</p>";
  let day = "";
  const rows = signals.map(item => {
    const p = item.pos;
    const [date,clock] = stamp(item.at).split(" ");
    const heading = date === day ? "" : `<h2 class="e-day">${esc(date)}</h2>`;
    day = date;
    const closing = /平仓/.test(item.action);
    const qty = p.qty == null ? "—" : number(p.qty)+" "+(p.unit || "");
    return `${heading}<article class="e-signal">
      <div class="e-row"><div class="e-pair">${instrument(p)}${direction(p)}</div><time>${esc(clock)}</time></div>
      <div class="e-event">${esc(item.action)}</div>
      <dl class="e-metrics">${metric(closing ? "平仓数量" : "仓位",qty)}${metric("开仓均价",number(p.entry))}
        ${closing ? metric("已实现盈亏", signed(p.realized),tone(p.realized)) : metric("报告价格",number(p.price))}</dl>
      ${original(item)}
    </article>`;
  }).join("");
  return `<div class="e-subtitle">最近 ${signals.length} 条信号 · 北京时间 · 金额单位 USDT</div>${rows}`;
}

function positionCard(p) {
  const contract = [p.kind,p.mode,p.lev == null ? "" : p.lev+"×"].filter(Boolean).join(" · ");
  return `<article class="eagle-card" data-holding>
    <h3>${esc(p.coin)} <span class="${p.long?"positive":"negative"}">${p.long?"做多":"做空"}</span></h3>
    <p class="muted">${esc(contract)}</p>
    <dl>
      ${metric("持仓数量",number(p.qty)+" "+(p.unit || ""))}
      ${metric("开仓均价",number(p.entry)+" USDT")}
      ${quoteField("币安实时标记价","price")}${quoteField("浮动盈亏","pnl")}
      ${quoteField("行情时间（北京）","time")}${quoteField("浮动收益率","pct")}
      ${metric("报告保证金",number(p.margin)+" USDT")}
      ${metric("实际杠杆",p.realLev == null ? "—" : number(p.realLev)+"×")}
      ${metric("强平价格",number(p.liq)+" USDT")}
      ${metric("已实现盈亏",number(p.realized)+" USDT")}
    </dl>
  </article>`;
}
function render() {
  if (!data || page === "board") return syncQuotes();
  const signature = page + phoneLayout.matches + JSON.stringify(page === "eagle-positions" ? data.reports : data.signals);
  if (signature === rendered) return syncQuotes();
  const [latest,...history] = data.reports;
  let html = "";
  if (page === "eagle-positions") {
    if (!latest) html = '<p>尚未收到熬鹰的全部持仓报告。</p>';
    else {
      if (phoneLayout.matches) html = phoneReport(latest);
      else {
        html = '<h2>最新持仓报告</h2><p>报告时间 · '+esc(time(latest.at))+'</p>';
        if (!latest.complete) html += '<p class="negative">这份报告的仓位明细不完整，请核对原文。</p>';
        else if (latest.count === 0) html += '<article class="eagle-card eagle-flat"><h2>空仓</h2><p>最新报告显示当前无持仓。</p></article>';
        else html += `<div class="e-live-summary">总浮动盈亏 <strong class="e-total">—</strong> USDT ${quoteStatus}</div>
          <p class="muted">${quoteNote}</p>
          <div class="eagle-grid">${latest.positions.map(positionCard).join("")}</div>`;
      }
      html += original(latest);
      if (history.length) html += '<h2>此前报告</h2>'+history.map(item=>'<details class="eagle-history" data-key="history-'+esc(item.id)+'"><summary><span>'+esc(phoneLayout.matches ? stamp(item.at) : time(item.at))+'</span> · '+(item.count == null?"数量待核对":item.count+" 个仓位")+(phoneLayout.matches ? chevron : "")+'</summary><pre>'+esc(item.text)+'</pre></details>').join("");
    }
  } else if (phoneLayout.matches) {
    html = phoneTrades(data.signals);
  } else {
    html = '<h2>开平仓与仓位调整</h2><p class="muted">最近 '+data.signals.length+' 条群内交易信号，按报告时间排列。</p>';
    html += data.signals.length ? data.signals.map(item=>'<article class="eagle-card"><h3>'+esc(item.action)+' · '+esc(item.pos.coin)+' · '+(item.pos.long?"做多":"做空")+'</h3><p class="muted">'+esc(time(item.at))+'</p><p>仓位 '+esc(number(item.pos.qty))+' '+esc(item.pos.unit)+' · 均价 '+esc(number(item.pos.entry))+' USDT</p>'+original(item)+'</article>').join("") : '<p>尚未收到交易信号。</p>';
  }
  const expanded = new Set([...$("#eagleContent").querySelectorAll("details[open]")].map(el=>el.dataset.key));
  $("#eagleContent").innerHTML = html;
  for (const el of $("#eagleContent").querySelectorAll("details")) el.open = expanded.has(el.dataset.key);
  rendered = signature;
  syncQuotes();
}
function updateStatus() {
  if (!data) return;
  const status = $("#eagleStatus");
  const online = data.lastSync && !data.error && Date.now()-data.lastSync < 120000;
  status.classList.toggle("online", !!online);
  if (!data.lastSync) status.textContent = "等待飞书同步 · 显示已保存的记录";
  else if (!online) status.textContent = (data.error ? "同步失败" : "同步延迟") + " · 上次同步 " + time(data.lastSync);
  else status.textContent = phoneLayout.matches ? "飞书同步 " + stamp(data.lastSync).split(" ").pop() + " 北京时间"
    : "熬鹰实盘群 · 最近同步 "+time(data.lastSync);
}
async function refresh() {
  if (busy) return;
  busy = true;
  $("#eagleRefresh").disabled = true;
  try {
    const response = await fetch("/api/eagle",{signal:AbortSignal.timeout(15000)});
    if (!response.ok) throw Error("读取失败");
    data = await response.json();
    updateStatus();
    render();
  } catch {
    $("#eagleStatus").classList.remove("online");
    $("#eagleStatus").textContent = "看板连接失败，持仓信息可能已过期。";
  } finally { busy = false; $("#eagleRefresh").disabled = false; }
}
function selectPage(next) {
  if (!pages.includes(next)) return;
  const changed = page !== next;
  page = next;
  document.body.dataset.page = page;
  $("#eaglePage").hidden = page === "board";
  $("#eagleTitle").textContent = page === "eagle-positions" ? "熬鹰持仓" : "熬鹰实盘";
  document.querySelectorAll(".page-tabs [data-page]").forEach(button=>button.setAttribute("aria-current",button.dataset.page === page ? "page" : "false"));
  try { localStorage.setItem("feishu-board-page",page); } catch {}
  render();
  if (page !== "board") {
    if (changed) $("#eaglePage").scrollTop = 0;
    void refresh();
  }
}
phoneLayout.addEventListener("change", () => { updateStatus(); render(); });
document.querySelector(".page-tabs").addEventListener("click",event=>{
  const button = event.target.closest("button[data-page]");
  if (button) selectPage(button.dataset.page);
});
$("#eagleRefresh").addEventListener("click",refresh);
document.addEventListener("visibilitychange",()=>{
  syncQuotes();
  if (!document.hidden && page !== "board") void refresh();
});
setInterval(()=>{if (!document.hidden && page !== "board") refresh();},5000);
function viewSignals() {
  selectPage("eagle-trades");
  $("#eaglePage").scrollTop = 0;
}
window.addEventListener("eagle-view",viewSignals);
function openPageLink() {
  const target = location.hash.slice(1);
  if (target !== "eagle-positions" && target !== "eagle-trades") return;
  history.replaceState(null,"",location.pathname + location.search);
  selectPage(target);
  $("#eaglePage").scrollTop = 0;
}
window.addEventListener("hashchange",openPageLink);
if (enabled && (location.hash === "#eagle-trades" || location.hash === "#eagle-positions")) openPageLink();
else selectPage(page);
