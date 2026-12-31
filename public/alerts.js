const $ = selector => document.querySelector(selector);
const panel = $("#alertsPanel");
const alertButtons = document.querySelectorAll('button[aria-controls="alertsPanel"]');
const inputs = [...panel.querySelectorAll("input")];
const applePhone = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const standalone = navigator.standalone || matchMedia("(display-mode: standalone)").matches;
let current, registration, bannerTimer;
const result = text => { $("#alertResult").textContent=text; };
const view = () => window.dispatchEvent(new Event("eagle-view"));
async function request(route,method="GET",body) {
  const options = {method,cache:"no-store",signal:AbortSignal.timeout(18000)};
  if (method !== "GET") {
    options.headers={"Content-Type":"application/json"};
    options.body=JSON.stringify(body ?? {});
  }
  const response=await fetch("/api/alerts/"+route,options);
  const data=await response.json();
  if (!response.ok) throw Error(data.error || "看板未能保存，请重试");
  return data;
}
function renderKinds(kinds) {
  inputs.forEach(input=>input.checked=kinds.includes(input.value));
  $("#alertRules").disabled=false;
  for (const button of alertButtons) button.classList.toggle("enabled",!!kinds.length);
  $("#alertSummary").textContent=kinds.length ? `已启用 ${kinds.length} 类提醒` : "所有交易提醒已暂停";
}
function renderHistory(items) {
  const history=$("#alertHistory");
  history.replaceChildren();
  if (!items.length) history.textContent="暂无新提醒。历史交易可在「熬鹰实盘」查看。";
  for (const item of items) {
    const article=document.createElement("article");
    const title=document.createElement("strong"), detail=document.createElement("span");
    title.textContent=item.title;
    detail.textContent=new Date(item.at).toLocaleDateString("zh-CN",{timeZone:"Asia/Shanghai"})+" · "+item.body;
    article.append(title,detail);
    history.append(article);
  }
}
function render(data) {
  current=data;
  renderKinds(data.kinds);
  renderHistory(data.recent);
  const hint=$("#pushHint"), link=$("#secureBoard");
  link.hidden=true;
  for (const b of panel.querySelectorAll(".push-actions button")) b.hidden=true;
  if (data.pushEnabled===false) {
    hint.textContent="此看板已关闭系统推送，仍可查看看板内提醒。";
    return;
  }
  if (!data.secureUrl) {
    hint.textContent="正在等待看板的 Tailscale HTTPS 连接。目前可使用看板内提醒。";
    return;
  }
  if (!applePhone || !data.secure) {
    hint.textContent="在 iPhone 上用 Safari 打开下方地址，点「分享」→「添加到主屏幕」。从主屏幕打开看板，进入「熬鹰实盘」→「提醒」开启推送。";
    link.hidden=false;
    link.href=data.secureUrl;
    link.textContent=data.secureUrl;
    return;
  }
  if (!standalone) {
    hint.textContent="请在 Safari 点「分享」→「添加到主屏幕」，然后从主屏幕图标打开看板，进入「熬鹰实盘」→「提醒」。";
    return;
  }
  if (!window.isSecureContext || !("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    hint.textContent="当前浏览器不支持推送。请使用 iOS 16.4 或更高版本，从主屏幕打开看板。";
    return;
  }
  const ok=data.subscribed && Notification.permission==="granted";
  $("#enablePush").hidden=ok || Notification.permission==="denied";
  $("#disablePush").hidden=!data.subscribed;
  $("#testPush").hidden=!ok;
  hint.textContent=Notification.permission==="denied" ? "请在 iPhone「设置」→「通知」中允许飞书看板发送通知。" :
    ok ? (data.failed ? "上次推送失败，请测试或重新开启。" : "本机已订阅。锁屏可显示币种、方向、仓位和报告价格。") :
    data.subscriptionKey ? "这台手机已通过另一图标订阅。开启后，推送将转到当前图标。" :
    "开启后，即使关闭网页，锁屏也会显示交易摘要。请仅在自己的设备上允许通知。";
}
async function sync() {
  const data=await request("status");
  if (data.pushEnabled===false || !applePhone || !data.secure || !standalone || !("serviceWorker" in navigator) || !("PushManager" in window)) return render(data);
  render({...data,subscribed:false,subscriptionKey:null});
  registration=await navigator.serviceWorker.register("/sw.js",{scope:"/"});
  registration=await navigator.serviceWorker.ready;
  const local=await registration.pushManager.getSubscription();
  const key=local?.toJSON().keys?.p256dh;
  render({...data,subscribed:data.subscribed && !!key && key===data.subscriptionKey});
}
async function run(action) {
  result("");
  const buttons=panel.querySelectorAll(".push-actions button");
  buttons.forEach(b=>b.disabled=true);
  try { await action(); }
  catch (e) {
    if (current) render(current);
    result(e.name==="Error" ? e.message : "操作未完成，请检查 Tailscale、网络和通知权限后重试。");
  } finally { buttons.forEach(b=>b.disabled=false); }
}
function openAlerts() {
  panel.showModal();
  void run(sync);
}
for (const button of alertButtons) button.addEventListener("click",openAlerts);
$("#alertsClose").onclick=()=>panel.close();
$("#alertRules").onchange=()=>run(async()=>{
  $("#alertRules").disabled=true;
  const kinds=inputs.filter(x=>x.checked).map(x=>x.value);
  const saved=await request("rules","PUT",{kinds});
  if (current) current.kinds=saved.kinds;
  renderKinds(saved.kinds);
  result("提醒设置已保存");
});
$("#enablePush").onclick=()=>run(async()=>{
  // 权限请求必须在点击的调用栈里直接发起。
  const permission=await Notification.requestPermission();
  if (permission!=="granted") { render(current); result("未允许通知，看板内提醒仍可用。"); return; }
  if (!registration) await sync();
  const key=current.publicKey.replaceAll("-","+").replaceAll("_","/");
  const bytes=Uint8Array.from(atob(key.padEnd(Math.ceil(key.length/4)*4,"=")),c=>c.charCodeAt(0));
  const manager=registration.pushManager;
  const subscription=await manager.getSubscription() || await manager.subscribe({userVisibleOnly:true,applicationServerKey:bytes});
  render(await request("subscription","PUT",{subscription:subscription.toJSON()}));
  result("已开启。点「发送测试推送」可验证锁屏通知。");
});
$("#disablePush").onclick=()=>run(async()=>{
  const subscription=await registration?.pushManager.getSubscription();
  const subscriptionKey=subscription?.toJSON().keys?.p256dh;
  render(await request("subscription","DELETE",{subscriptionKey}));
  if (subscription) await subscription.unsubscribe();
  result("本机推送已关闭");
});
$("#testPush").onclick=()=>run(async()=>{
  render(await request("test","POST"));
  result("Apple 已接收测试请求，请查看通知中心。");
});
function banner(alert) {
  const el=$(".signal-banner");
  $("#alertView strong").textContent=alert.title;
  $("#alertView span").textContent=alert.body;
  el.hidden=false;
  clearTimeout(bannerTimer);
  bannerTimer=setTimeout(()=>el.hidden=true,10000);
}
$("#alertDismiss").onclick=()=>$(".signal-banner").hidden=true;
$("#alertView").onclick=()=>{ $(".signal-banner").hidden=true; view(); };
$("#previewAlert").onclick=()=>{
  panel.close();
  banner({title:"预览 · 熬鹰减仓 · BTCUSDT 做空",body:"仅展示提醒样式，不代表实际交易。"});
};
navigator.serviceWorker?.addEventListener("message",event=>{
  if (event.data==="eagle-view") view();
});
function connectAlerts(es,desktopEnabled) {
  es.addEventListener("hello",()=>{ void sync().catch(()=>{ if (panel.open) result("暂时无法连接提醒服务"); }); });
  es.addEventListener("eagle-rules",e=>{
    const {kinds}=JSON.parse(e.data);
    if (current) current.kinds=kinds;
    renderKinds(kinds);
  });
  es.addEventListener("eagle-alert",e=>{
    const alert=JSON.parse(e.data);
    if (current) {
      current.recent=[alert,...current.recent].slice(0,30);
      if (panel.open) renderHistory(current.recent);
    }
    banner(alert);
    if (!applePhone && desktopEnabled() && window.Notification?.permission==="granted") {
      const n=new Notification(alert.title,{body:alert.body,tag:alert.id});
      n.onclick=()=>{window.focus();view();};
    }
  });
}

export { connectAlerts };
