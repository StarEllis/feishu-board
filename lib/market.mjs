// 行情：DexScreener 查币（市值/流动性/成交），GeckoTerminal 拿 K 线。都是免 key 的公开接口。

const EVM = /\b0x[a-fA-F0-9]{40}\b/g;
const SOL = /(?<![A-Za-z0-9])[1-9A-HJ-NP-Za-km-z]{32,44}(?![A-Za-z0-9])/g;

/** 从文本里抽候选地址（真假靠 DexScreener 查得到交易对来判定） */
export function extractAddresses(text) {
  const out = new Set();
  for (const m of text.matchAll(EVM)) out.add(m[0].toLowerCase());
  for (const m of text.matchAll(SOL)) {
    const s = m[0];
    // 纯字母/纯数字的长串基本是别的东西，至少要大小写+数字混合
    if (/\d/.test(s) && /[a-z]/.test(s) && /[A-Z]/.test(s)) out.add(s);
  }
  return [...out];
}

const infoCache = new Map(); // addr -> { at, data | null }
const inflight = new Map();
const INFO_TTL = 60_000;

async function getJson(url) {
  const r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(12_000) });
  if (!r.ok) throw new Error(`${new URL(url).host} HTTP ${r.status}`);
  return r.json();
}

/** 查一个地址；查不到交易对返回 null（说明不是代币，比如钱包地址） */
export async function tokenInfo(addr, { maxAge = INFO_TTL } = {}) {
  const c = infoCache.get(addr);
  if (c && Date.now() - c.at < maxAge) return c.data;
  if (inflight.has(addr)) return inflight.get(addr);
  const p = (async () => {
    try {
      const j = await getJson(`https://api.dexscreener.com/latest/dex/tokens/${addr}`);
      const pairs = (j.pairs ?? []).filter(Boolean);
      if (!pairs.length) { infoCache.set(addr, { at: Date.now(), data: null }); return null; }
      pairs.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
      const p0 = pairs[0];
      const base = p0.baseToken?.address?.toLowerCase() === addr.toLowerCase() ? p0.baseToken : p0.quoteToken;
      const data = {
        chainId: p0.chainId,
        pair: p0.pairAddress,
        symbol: base?.symbol ?? "?",
        name: base?.name ?? "",
        priceUsd: Number(p0.priceUsd) || null,
        mcap: p0.marketCap ?? p0.fdv ?? null,
        liq: p0.liquidity?.usd ?? null,
        vol24: p0.volume?.h24 ?? null,
        chg24: p0.priceChange?.h24 ?? null,
        url: p0.url,
        image: p0.info?.imageUrl ?? null,
        createdAt: p0.pairCreatedAt ?? null,
      };
      infoCache.set(addr, { at: Date.now(), data });
      return data;
    } catch (e) {
      if (c) return c.data; // 网络抖动时用旧值
      throw e;
    } finally {
      inflight.delete(addr);
    }
  })();
  inflight.set(addr, p);
  return p;
}

const GECKO_NET = { solana: "solana", bsc: "bsc", ethereum: "eth", base: "base", arbitrum: "arbitrum", polygon: "polygon_pos", avalanche: "avax", sui: "sui-network", ton: "ton", tron: "tron" };
const RANGES = { "1h": { agg: 1, limit: 60 }, "6h": { agg: 5, limit: 72 }, "24h": { agg: 15, limit: 96 }, "7d": { agg: 60, limit: 168, tf: "hour", aggH: 1 } };
const candleCache = new Map();

/** 返回 [{t: 秒, c: 收盘价}] 升序 */
export async function candles(chainId, pair, range = "24h") {
  const net = GECKO_NET[chainId];
  if (!net || !pair) return [];
  const key = `${net}:${pair}:${range}`;
  const c = candleCache.get(key);
  if (c && Date.now() - c.at < 60_000) return c.data;
  const r = RANGES[range] ?? RANGES["24h"];
  const url = r.tf === "hour"
    ? `https://api.geckoterminal.com/api/v2/networks/${net}/pools/${pair}/ohlcv/hour?aggregate=${r.aggH}&limit=${r.limit}&currency=usd`
    : `https://api.geckoterminal.com/api/v2/networks/${net}/pools/${pair}/ohlcv/minute?aggregate=${r.agg}&limit=${r.limit}&currency=usd`;
  try {
    const j = await getJson(url);
    const list = j?.data?.attributes?.ohlcv_list ?? [];
    const data = list.map((x) => ({ t: x[0], c: x[4] })).sort((a, b) => a.t - b.t);
    candleCache.set(key, { at: Date.now(), data });
    return data;
  } catch {
    return c?.data ?? [];
  }
}

/** 估算某个时间点的价格：用 24h/7d K 线里最接近的那根 */
export async function priceAt(chainId, pair, tsSec) {
  const age = Date.now() / 1000 - tsSec;
  const range = age < 23 * 3600 ? "24h" : age < 6.9 * 86400 ? "7d" : null;
  if (!range) return null;
  const list = await candles(chainId, pair, range);
  if (!list.length || tsSec < list[0].t - 3600) return null;
  let best = list[0];
  for (const x of list) if (Math.abs(x.t - tsSec) < Math.abs(best.t - tsSec)) best = x;
  return best.c;
}
