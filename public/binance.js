// USDⓈ-M 永续标记价。浏览器只订阅公开交易对，不发送数量、方向或成本。
const STREAM = "wss://fstream.binance.com/market/stream?streams=";
const REST = "https://fapi.binance.com/fapi/v1/premiumIndex";
const MAX_AGE = 12_000;

export function watchMarks(symbols, callback, platform = globalThis) {
  const wanted = new Set(symbols
    .filter(s => typeof s === "string")
    .map(s => s.toUpperCase())
    .filter(s => /^[A-Z0-9\p{Script=Han}]{1,28}USDT$/u.test(s)));
  if (!wanted.size) { callback(new Map()); return () => {}; }

  const now = platform.now ?? Date.now;
  const marks = new Map();
  const streams = [...wanted].map(s => encodeURIComponent(s.toLowerCase()) + "@markPrice@1s");
  let socket, controller, timeout, stopped = false, published = false;
  let retry = 1000, connectAt = 0, lastStream = 0;
  let pollAt = now() + 3000;

  function publish(changed = false) {
    for (const [symbol, mark] of marks) {
      if (now() - mark.time >= MAX_AGE) {
        marks.delete(symbol);
        changed = true;
      }
    }
    if (!stopped && (changed || !published)) {
      published = true;
      callback(new Map(marks));
    }
  }

  function accept(symbol, raw, time) {
    if (!wanted.has(symbol) || !Number.isSafeInteger(time) || time > now() + 3000 ||
        now() - time >= MAX_AGE || time <= (marks.get(symbol)?.time ?? 0)) return false;
    if (typeof raw !== "string" || !/^\d+(?:\.\d+)?$/.test(raw)) return false;
    const price = Number(raw);
    if (!Number.isFinite(price) || price <= 0) return false;
    marks.set(symbol, { price, time });
    return true;
  }

  function disconnect() {
    const previous = socket;
    socket = null;
    if (previous) {
      previous.onclose = previous.onerror = previous.onmessage = null;
      previous.close();
    }
    connectAt = now() + retry;
    retry = Math.min(30_000, retry * 2);
  }

  function connect() {
    lastStream = now();
    let ws;
    try { ws = new platform.WebSocket(STREAM + streams.join("/")); }
    catch { disconnect(); return; }
    socket = ws;
    ws.onmessage = ({data}) => {
      if (stopped || socket !== ws) return;
      let frame;
      try { frame = JSON.parse(data); } catch { return; }
      const m = frame?.data;
      if (m?.e !== "markPriceUpdate" || (m.st != null && m.st !== 1) ||
          typeof m.s !== "string" || frame.stream !== m.s.toLowerCase() + "@markPrice@1s") return;
      if (accept(m.s, m.p, m.E)) {
        lastStream = now();
        retry = 1000;
        publish(true);
      }
    };
    ws.onerror = ws.onclose = () => {
      if (!stopped && socket === ws) disconnect();
    };
  }

  async function read(symbol, signal) {
    const url = symbol ? REST + "?symbol=" + encodeURIComponent(symbol) : REST;
    try {
      const response = await platform.fetch(url, {
        signal, credentials:"omit", referrerPolicy:"no-referrer", cache:"no-store", redirect:"error"
      });
      if (stopped || signal.aborted) return;
      if (response.status === 451 || response.status === 403) {
        marks.clear();
        publish(true);
        stop();
        return;
      }
      if (response.status === 429 || response.status === 418) {
        const seconds = Number(response.headers.get("Retry-After"));
        pollAt = Math.max(pollAt, now() + (seconds > 0 ? seconds : 60) * 1000);
      }
      if (!response.ok) return;
      const data = await response.json();
      if (stopped || signal.aborted) return;
      let changed = false;
      for (const item of Array.isArray(data) ? data : [data]) {
        if (symbol && item?.symbol !== symbol) continue;
        if (accept(item?.symbol, item?.markPrice, item?.time)) changed = true;
      }
      if (changed) publish(true);
    } catch { /* 网络或跨域请求失败时，按币安时间戳淘汰旧价。 */ }
  }

  function tick() {
    if (stopped) return;
    if (socket && now() - lastStream >= MAX_AGE) disconnect();
    if (!socket && now() >= connectAt) connect();
    if (published || now() >= pollAt) publish();
    if (stopped || controller || now() < pollAt) return;
    const missing = [...wanted].filter(s => !marks.has(s) || now() - marks.get(s).time >= 4000);
    if (!missing.length) return;
    // 连接慢或部分交易对中断时单独补价，合约较多则合并为一次请求。
    pollAt = now() + 5000;
    const request = new AbortController();
    controller = request;
    timeout = platform.setTimeout(() => request.abort(), 4500);
    const requests = missing.length > 8 ? [null] : missing;
    Promise.all(requests.map(s => read(s, request.signal))).finally(() => {
      platform.clearTimeout(timeout);
      controller = null;
    });
  }

  const timer = platform.setInterval(tick, 1000);
  connect();
  function stop() {
    stopped = true;
    platform.clearInterval(timer);
    platform.clearTimeout(timeout);
    controller?.abort();
    disconnect();
  }
  return stop;
}
