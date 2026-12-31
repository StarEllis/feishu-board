import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, rmSync, statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomBytes} from "node:crypto";
import {generateVAPIDKeys,generateRequestDetails} from "web-push";
import {EagleAlerts,signalAlert} from "../lib/alerts.mjs";
import {parseEagleMessage} from "../lib/eagle.mjs";

const now = 1800000000000;
const example=(id,action="减仓")=>parseEagleMessage({id,ts:now,text:[
  "熬鹰交易信号","注意，"+action,"币种：BTCUSDT 永续 | 全仓 | 10x",
  "方向：做空","原仓位：2 BTC","现仓位：1 BTC","当前价格：23000"
].join("\n")});
const device="192.0.2.7";
const sub={endpoint:"https://web.push.apple.com/fake",keys:{p256dh:generateVAPIDKeys().publicKey,auth:randomBytes(16).toString("base64url")}};
function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),"board-test-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const events=[],sent=[];
  const options={file:join(dir,"alerts.json"),host:"device.example.ts.net",now:()=>now,
    emit:(name,a)=>events.push([name,a]), sendPush:async(...args)=>{sent.push(generateRequestDetails(...args));}};
  const alerts=new EagleAlerts(options);
  return {alerts,events,sent,options};
}
test("分类只识别熬鹰交易信号，带杠杆的减仓仍属于减仓",()=>{
  for (const [text,kind] of [["新开仓","open"],["减仓（杠杆 5x - 10x）","reduce"],["平仓","close"],["加仓","add"],["持仓更新（杠杆 3x -> 5x）","leverage"]]) {
    assert.equal(signalAlert(example("a",text)).kind,kind);
  }
  assert.equal(signalAlert({kind:"snapshot"}),null);
  assert.equal(signalAlert(example("x","未知")),null);
  assert.match(signalAlert(example("z")).body,/2 → 1 BTC/);
});
test("忽略历史、重复、编辑、重复转发和未选择的类型，重启后仍然去重",async t=>{
  const {alerts,options,events,sent}=setup(t);
  alerts.subscribe(device,sub);
  alerts.accept({...example("old"),at:now-301000});
  alerts.accept({...example("before"),receivedAt:now-1});
  alerts.accept(example("a","加仓"));
  alerts.accept(example("b","持仓更新（杠杆 2x - 5x）"));
  for(const [id,action] of [["1","新开仓"],["2","减仓"],["3","平仓"],["4","平仓"],["2","减仓"]])alerts.accept(example(id,action));
  await new Promise(resolve=>setImmediate(resolve));
  await alerts.drain();
  const restarted=new EagleAlerts(options);
  restarted.accept(example("2","开仓"));
  restarted.accept(example("5","减仓"));
  assert.deepEqual(events.map(([,ev])=>ev.kind),["open","reduce","close"]);
  assert.equal(sent.length,3);
  assert.equal(sent[0].headers["Content-Encoding"],"aes128gcm");
  assert.equal(statSync(options.file).mode&0o777,0o600);
  assert.equal(restarted.info(device).recent.length,3);
  assert(!JSON.stringify(restarted.info(device)).includes(sub.endpoint));
  assert(!JSON.stringify(restarted.info(device)).includes(alerts.state.keys.privateKey));
});
test("订阅限定 Apple，测试推送独立，失败重试，失效后移除",async t=>{
  const {alerts,events,sent}=setup(t);
  assert(!alerts.subscribe(device,{...sub,endpoint:"https://example.org/not-apple"}));
  assert(!alerts.subscribe(device,{...sub,endpoint:"https://web.push.apple.com.example.org/abc"}));
  assert(alerts.subscribe(device,sub));
  assert.equal(await alerts.test(device),"sent");
  assert.equal(await alerts.test(device),"wait");
  assert.equal(events.length,0);
  assert.equal(sent.length,1);
  alerts.sendPush=async()=>{throw Object.assign(Error("mock"),{statusCode:503});};
  alerts.accept(example("1"));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(alerts.state.queue.length,1);
  alerts.sendPush=async()=>{throw Object.assign(Error("mock"),{statusCode:410});};
  alerts.now=()=>now+6000;
  await alerts.drain();
  assert(!alerts.info(device).subscribed);
  assert.equal(alerts.state.queue.length,0);
});
test("同一手机重新添加主屏幕后，旧图标不能撤销新图标的推送",t=>{
  const {alerts,options}=setup(t);
  const next={endpoint:sub.endpoint+"2",keys:{...sub.keys,p256dh:generateVAPIDKeys().publicKey}};
  assert(alerts.subscribe(device,sub));
  assert(alerts.subscribe(device,next));
  const active=new EagleAlerts(options);
  assert.equal(active.info(device).subscriptionKey,next.keys.p256dh);
  assert.equal(active.info(null).subscriptionKey,null);
  assert(!active.unsubscribe(device,sub.keys.p256dh));
  assert(!active.unsubscribe(device,undefined));
  assert(active.info(device).subscribed);
  assert(active.unsubscribe(device,next.keys.p256dh));
  assert(!active.info(device).subscribed);
});
test("停用推送时清除重试队列，拒绝新订阅和测试，保留看板内提醒",async t=>{
  const {alerts,options,sent,events}=setup(t);
  alerts.subscribe(device,sub);
  alerts.sendPush=async()=>{throw Object.assign(Error("mock"),{statusCode:503});};
  alerts.accept(example("1"));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(alerts.state.queue.length,1);
  const muted=new EagleAlerts({...options,pushEnabled:false});
  assert.equal(muted.info(device).pushEnabled,false);
  assert.equal(muted.info(device).subscribed,false);
  assert.equal(muted.subscribe(device,sub),false);
  assert.equal(await muted.test(device),"gone");
  muted.accept(example("2","平仓"));
  await muted.drain();
  assert.equal(muted.state.queue.length,0);
  assert.equal(events.length,2);
  assert.equal(sent.length,0);
  assert.equal(new EagleAlerts(options).state.queue.length,0);
});
test("更新规则即时生效，暂停后不推送，重新开启不补发",t=>{
  const {alerts,events}=setup(t);
  assert(!alerts.setKinds(["bad"]));
  alerts.setKinds([]);
  alerts.accept(example("1"));
  alerts.setKinds(["reduce","add"]);
  alerts.accept(example("1"));
  alerts.accept(example("2","加仓"));
  assert.deepEqual(events.filter(([n])=>n==="eagle-alert").map(([,a])=>a.kind),["add"]);
});
