import assert from "node:assert/strict";
import test from "node:test";
import {setImmediate as flush} from "node:timers/promises";
import {watchMarks} from "../public/binance.js";

const epoch = 1_800_000_000_000;
function setup(t, symbols = ["BTCUSDT"]) {
  t.mock.timers.enable({apis:["Date","setInterval","setTimeout"], now:epoch});
  const sockets=[], events=[], calls=[];
  const env={
    setInterval, clearInterval, setTimeout, clearTimeout,
    WebSocket:class {
      constructor(url) { this.url=url; sockets.push(this); }
      sendMark(s="BTCUSDT", p="51004.03", E=Date.now(), extra={}) {
        this.onmessage?.({data:JSON.stringify({
          stream:s.toLowerCase()+"@markPrice@1s",data:{e:"markPriceUpdate",s,p,E,...extra}
        })});
      }
      close() { this.closed=true; }
    },
    async fetch(url,opts) {
      calls.push({url,opts});
      return env.reply?.(url) ?? {ok:false,status:503};
    }
  };
  const stop=watchMarks(symbols, m=>events.push(m), env);
  t.after(stop);
  async function advance(seconds) {
    for (let i=0;i<seconds;i++) { t.mock.timers.tick(1000); await flush(); }
  }
  return {sockets,events,calls,stop,env,advance};
}

test("只订阅去重后的币安交易对，丢弃错币、乱序、重复、过期、异常时间及非法价格", async t=>{
  const {sockets:[ws],events,calls,advance}=setup(t,["btcusdt","BTCUSDT","BTC/USDT","BTCUSDC","x?qty=2USDT"]);
  assert.equal(ws.url,"wss://fstream.binance.com/market/stream?streams=btcusdt@markPrice@1s");
  ws.onmessage({data:"invalid"});
  ws.sendMark("ETHUSDT");
  ws.sendMark("BTCUSDT","7",epoch,{st:2});
  ws.sendMark("BTCUSDT","9",epoch-12000);
  ws.sendMark("BTCUSDT","8",epoch+6000);
  for (const bad of ["0","-1","0x10","Infinity","",true,[]]) ws.sendMark("BTCUSDT",bad);
  assert.equal(events.length,0);
  ws.sendMark();
  ws.sendMark("BTCUSDT","42");
  ws.sendMark("BTCUSDT","23",epoch-1000);
  assert.equal(events.length,1);
  assert.deepEqual(events[0].get("BTCUSDT"),{price:51004.03,time:epoch});
  for(let i=0;i<6;i++){ await advance(1); ws.sendMark(); }
  assert.equal(calls.length,0);
  assert.equal(events[0].get("BTCUSDT").time,epoch);
});

test("行情部分失联时单独过期，最后一笔过期后主动清空",async t=>{
  const {sockets:[ws],events,advance,calls}=setup(t,["BTCUSDT","ETHUSDT"]);
  ws.sendMark();
  await advance(3);
  ws.sendMark("ETHUSDT","1234.5");
  await advance(9);
  assert.deepEqual([...events.at(-1).keys()],["ETHUSDT"]);
  await advance(3);
  assert.equal(events.at(-1).size,0);
  assert.equal(ws.closed,true);
  assert(calls.length<=6);
});

test("重连期间以官方 REST 补价，不允许延迟返回的旧值覆盖新推送",async t=>{
  const {env,sockets,calls,events,advance}=setup(t);
  let reply;
  env.reply=()=>new Promise(resolve=>{reply=resolve;});
  sockets[0].onerror();
  await advance(1);
  assert.equal(sockets.length,2);
  sockets[1].onclose();
  await advance(1);
  assert.equal(sockets.length,2);
  await advance(1);
  assert.equal(sockets.length,3);
  assert.equal(events.at(-1).size,0);
  assert.equal(calls[0].url,"https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT");
  assert.equal(calls[0].opts.credentials,"omit");
  assert.equal(calls[0].opts.referrerPolicy,"no-referrer");
  sockets[2].sendMark();
  reply({ok:true,json:async()=>({symbol:"BTCUSDT",markPrice:"1",time:epoch})});
  await flush();
  assert.equal(events.at(-1).get("BTCUSDT").price,51004.03);
  env.reply=()=>({ok:true,json:async()=>({symbol:"BTCUSDT",markPrice:"50234.50",time:Date.now()})});
  await advance(5);
  assert.equal(events.at(-1).get("BTCUSDT").price,50234.5);
});

test("主动停止后终止请求、忽略迟到消息且不再重连",async t=>{
  const {env,sockets,calls,events,advance,stop}=setup(t);
  let respond;
  env.reply=()=>new Promise(resolve=>{respond=resolve;});
  await advance(3);
  stop();
  assert.equal(calls[0].opts.signal.aborted,true);
  assert.equal(sockets[0].closed,true);
  respond({ok:true,json:async()=>({symbol:"BTCUSDT",markPrice:"1",time:Date.now()})});
  await advance(40);
  assert.deepEqual(events,[new Map()]);
  assert.equal(calls.length,1);
  assert.equal(sockets.length,1);
});

test("访问受限时停止重试，限流时按 Retry-After 暂停补价",async t=>{
  const {env,sockets,calls,events,advance}=setup(t);
  env.reply=()=>({ok:false,status:429,headers:{get:()=>"30"}});
  await advance(32);
  assert.equal(calls.length,1);
  env.reply=()=>({ok:false,status:451});
  await advance(50);
  assert.equal(calls.length,2);
  assert.equal(events.at(-1).size,0);
  assert.equal(sockets.at(-1).closed,true);
});
