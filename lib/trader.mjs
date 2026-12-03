// 实盘播报解析：「XX当前全部持仓」每分钟快照 + 「XX交易信号 / 注意，新开仓|平仓」。
// 只认这类固定格式的机器人播报，其它消息返回 null。

const num = (s) => {
  // 很小的价格写成 0.0{2}3714：{2} 表示小数点后有 2 个 0，即 0.003714
  const plain = (s ?? "").replace(/0\.0\{(\d+)\}/, (_, n) => `0.${"0".repeat(Number(n))}`);
  const m = /-?[\d,]+(?:\.\d+)?/.exec(plain);
  return m ? Number(m[0].replace(/,/g, "")) : null;
};
const pctOf = (s) => {
  const m = /\((-?[\d.]+)%\)/.exec(s ?? "");
  return m ? Number(m[1]) : null;
};

function fields(block) {
  const f = {};
  for (const line of block.split("\n")) {
    const m = /^\s*(?:\d+\.\s*)?([一-龥]{2,8})[：:]\s*(.+?)\s*$/.exec(line);
    if (m && !(m[1] in f)) f[m[1]] = m[2];
  }
  return f;
}

function position(f) {
  if (!f["币种"]) return null;
  const parts = f["币种"].split("|").map((s) => s.trim());
  const [coin, kind = ""] = parts[0].split(/\s+/);
  const lev = num(parts.find((p) => /x$/i.test(p)) ?? "");
  // 加仓 / 持仓更新 信号写的是「原仓位 → 现仓位」
  const qtyText = f["持仓量"] ?? f["现仓位"] ?? f["平仓数量"] ?? f["开仓数量"] ?? "";
  return {
    coin, kind, mode: parts.find((p) => /仓$/.test(p)) ?? "", lev,
    long: !/空/.test(f["方向"] ?? ""),
    qty: num(qtyText), unit: qtyText.replace(/^\s*-?[\d.,]+/, "").trim(), // 单位本身可能带数字，如 1000PEPE
    prevQty: num(f["原仓位"]),
    entry: num(f["开仓均价"]), price: num(f["当前价格"]), mark: num(f["标记价格"]),
    margin: num(f["保证金"]), realLev: num(f["实际杠杆"]), liq: num(f["强平价格"]),
    float: num(f["浮动收益"]), floatPct: pctOf(f["浮动收益"]),
    realized: num(f["已实现盈亏"]), realizedPct: pctOf(f["已实现盈亏"]),
  };
}

function updatedAt(f, fallback) {
  const m = /(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\s*UTC([+-]\d+)?/.exec(f["更新时间"] ?? "");
  if (!m) return fallback;
  const off = Number(m[7] ?? 8);
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - off, +m[5], +m[6]);
}

/** 返回 { kind: "snapshot", trader, positions, totals, at } | { kind: "signal", trader, action, pos, at } | null */
export function parseTrade(text, ts) {
  // 转发机器人改消息时会在前面加「✏️ 已编辑 / 原消息: [...](...)」，从正文标题行开始取
  const lines = text.split("\n");
  const head = lines.findIndex((l) => /^\s*\S{1,20}(当前全部持仓|交易信号)\s*$/.test(l));
  if (head < 0) return null;
  const title = lines[head].trim();
  const body = lines.slice(head + 1).join("\n");
  const trader = title.replace(/(当前全部持仓|交易信号)$/, "").trim() || "实盘";

  if (title.endsWith("当前全部持仓")) {
    const chunks = body.split(/\n(?=\s*\d+\.\s*币种[：:])/);
    const positions = chunks.slice(1).map((c) => position(fields(c))).filter(Boolean);
    const tail = fields(chunks.at(-1));
    const all = fields(body);
    return {
      kind: "snapshot", trader, positions,
      totals: { margin: num(all["总保证金"]), float: num(all["总浮动收益"]), realized: num(all["总已实现盈亏"]) },
      at: updatedAt(tail, ts),
    };
  }
  // 「注意，持仓更新（杠杆 10x - 5x）」这类带空格，取整行
  const act = /注意[，,]\s*([^\n]+)/.exec(body)?.[1]?.trim().replace(/[!！。]+$/, "") ?? "信号";
  const f = fields(body);
  const pos = position(f);
  if (!pos) return null;
  return { kind: "signal", trader, action: act, pos, at: updatedAt(f, ts) };
}
