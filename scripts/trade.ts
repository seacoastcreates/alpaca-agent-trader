// Place a trade by hand and record it in Rulebook Trader as a bot-owned position (strategy "manual").
// The bot shows it on the dashboard and writes the `trades` row when it closes, but never exits it on its own:
// exit rules only run for strategies in STRATEGY_BY_ID, and "manual" is not one of them.
//
//   npm run trade -- status
//   npm run trade -- buy AAPL 10                          shares at market
//   npm run trade -- buy AAPL 10 --limit 201.50           shares with a limit
//   npm run trade -- buy AAPL 10 --stop 190 --target 220  shares with broker-held stop and/or target
//   npm run trade -- buy AAPL261218C00200000 2            option (OCC symbol), limit at the bid-ask midpoint
//   npm run trade -- buy AAPL261218C00200000 2 --limit 3.10
//   npm run trade -- close AAPL                           by underlying ticker; options re-price at the bid until filled
//
// Long only (shares, calls, puts), one position per underlying, whole position closes: the same limits as the bot.

export {}; // a module, so `main` does not collide with the other scripts when Next type-checks

const STRATEGY = "manual";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) flags[argv[i].slice(2)] = argv[++i] ?? "";
    else pos.push(argv[i]);
  }
  return { pos, flags };
}

function price(flags: Record<string, string>, key: string) {
  if (!(key in flags)) return undefined;
  const n = Number(flags[key]);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--${key} needs a positive price`);
  return n;
}

async function main() {
  const alpaca = await import("../src/lib/alpaca");
  const { db, positions, signals } = await import("../src/lib/db");
  const { eq } = await import("drizzle-orm");
  const { parseOcc } = await import("../src/lib/options");
  const { closeOne } = await import("../src/lib/engine");
  const { getSettings } = await import("../src/lib/settings");
  const { etDay } = await import("../src/lib/time");

  const { pos: args, flags } = parseArgs(process.argv.slice(2));
  const [cmd, rawSymbol, rawQty] = args;

  async function status() {
    const [clock, account, live, orders, ours, settings] = await Promise.all([
      alpaca.getClock(), alpaca.getAccount(), alpaca.getPositions(), alpaca.getOrders({ status: "open" }),
      db.select().from(positions), getSettings(),
    ]);
    console.log(`market ${clock.is_open ? "open" : "closed"} | equity ${account.equity} | cash ${account.cash} | buying power ${account.buying_power} | kill switch ${settings.killSwitch ? "ON" : "off"}`);
    console.log(`\nRulebook positions (${ours.length}):`);
    for (const p of ours) {
      const l = live.find((x) => x.symbol === (p.contract ?? p.symbol));
      console.log(`  ${p.contract ?? p.symbol} ${p.state} ${p.strategyId} qty ${p.qty} entry ${p.entryPrice ?? "-"}` +
        (l ? ` now ${l.current_price} P&L ${l.unrealized_pl} (${(Number(l.unrealized_plpc) * 100).toFixed(2)}%)` : ""));
    }
    const stray = live.filter((l) => !ours.some((p) => (p.contract ?? p.symbol) === l.symbol));
    if (stray.length) {
      console.log(`\nIn the Alpaca account but not tracked by Rulebook (${stray.length}):`);
      for (const l of stray) console.log(`  ${l.symbol} qty ${l.qty} avg ${l.avg_entry_price} now ${l.current_price} P&L ${l.unrealized_pl}`);
    }
    console.log(`\nOpen orders (${orders.length}):`);
    for (const o of orders) console.log(`  ${o.symbol} ${o.side} ${o.qty} ${o.type} limit ${o.limit_price ?? "-"} stop ${o.stop_price ?? "-"} ${o.status}`);
  }

  if (cmd === "status" || !cmd) return status();

  if (cmd === "buy") {
    if (!rawSymbol || !rawQty) throw new Error("usage: buy <TICKER | OCC option symbol> <qty> [--limit p] [--stop p] [--target p]");
    const orderSymbol = rawSymbol.toUpperCase();
    const qty = Number(rawQty);
    if (!Number.isInteger(qty) || qty <= 0) throw new Error("qty must be a whole number above 0");
    const occ = parseOcc(orderSymbol);
    const underlying = occ ? occ.root : orderSymbol;
    let limit = price(flags, "limit");
    const stop = price(flags, "stop");
    const target = price(flags, "target");
    if (occ && (stop || target)) throw new Error("--stop/--target are broker orders on shares; Alpaca has none for options");

    const existing = await db.query.positions.findFirst({ where: eq(positions.symbol, underlying) });
    if (existing) throw new Error(`Rulebook already holds ${existing.contract ?? existing.symbol} (${existing.state}); it tracks one position per underlying`);
    const clock = await alpaca.getClock();
    if (!clock.is_open) throw new Error("The market is closed; orders go in 9:30-16:00 ET.");
    const [account, snaps] = await Promise.all([alpaca.getAccount(), alpaca.getSnapshots([underlying])]);
    const underlyingPrice = snaps[underlying]?.latestTrade?.p ?? null;

    let delta: number | null = null;
    let iv: number | null = null;
    if (occ) {
      const snap = (await alpaca.getOptionSnapshots([orderSymbol]))[orderSymbol];
      const bid = snap?.latestQuote?.bp;
      const ask = snap?.latestQuote?.ap;
      delta = snap?.greeks?.delta ?? null;
      iv = snap?.impliedVolatility ?? null;
      if (!limit) {
        if (!bid || !ask) throw new Error(`No quote for ${orderSymbol}; pass --limit`);
        const tick = (bid + ask) / 2 >= 3 ? 0.05 : 0.01;
        limit = Math.min(Math.ceil((bid + ask) / 2 / tick - 1e-9) * tick, ask); // midpoint, like the bot's entries
      }
    }

    const order = await alpaca.submitOrder({
      symbol: orderSymbol, qty: String(qty), side: "buy", time_in_force: "day",
      client_order_id: `aat-e-${STRATEGY}-${underlying}-${Date.now()}`,
      ...(limit ? { type: "limit", limit_price: limit.toFixed(2) } : { type: "market" }),
      ...(stop && target
        ? { order_class: "bracket", stop_loss: { stop_price: stop.toFixed(2) }, take_profit: { limit_price: target.toFixed(2) } }
        : stop ? { order_class: "oto", stop_loss: { stop_price: stop.toFixed(2) } }
        : target ? { order_class: "oto", take_profit: { limit_price: target.toFixed(2) } } : {}),
    });
    const signalPrice = occ ? (limit ?? null) : underlyingPrice;
    const [signal] = await db.insert(signals).values({
      day: etDay(), symbol: underlying, strategyId: STRATEGY, kind: "entry", price: underlyingPrice ?? limit ?? 0,
      indicators: {}, status: "ordered", reason: flags.note || "placed by hand", orderId: order.id,
    }).returning({ id: signals.id });
    await db.insert(positions).values({
      symbol: underlying, strategyId: STRATEGY, state: "pending", qty, entryOrderId: order.id,
      instrument: occ ? (occ.type === "C" ? "call" : "put") : "shares",
      contract: occ ? orderSymbol : null, multiplier: occ ? 100 : 1,
      strike: occ?.strike ?? null, expiration: occ?.expiration ?? null, entryDelta: delta, entryIv: iv,
      underlyingEntryPrice: underlyingPrice, stopPrice: stop ?? null, takeProfitPrice: target ?? null,
      signalId: signal.id, signalAt: new Date(), signalPrice, equityAtEntry: Number(account.equity), appVersion: "manual",
    });
    console.log(`submitted: buy ${orderSymbol} x${qty} ${limit ? `limit $${limit.toFixed(2)}` : "at market"}${stop ? ` stop $${stop}` : ""}${target ? ` target $${target}` : ""}`);

    // Mark the fill ourselves so the dashboard is right at once (the bot's next tick would do the same).
    for (let i = 0; i < 15; i++) {
      await sleep(2000);
      const o = await alpaca.getOrder(order.id);
      if (o.status === "filled") {
        await db.update(positions).set({
          state: "open", qty: Number(o.filled_qty), entryPrice: Number(o.filled_avg_price), highWater: underlyingPrice,
          entryFilledAt: o.filled_at ? new Date(o.filled_at) : new Date(),
        }).where(eq(positions.symbol, underlying));
        console.log(`filled: ${orderSymbol} x${o.filled_qty} @ $${o.filled_avg_price}`);
        return;
      }
      if (["canceled", "expired", "rejected"].includes(o.status)) {
        await db.delete(positions).where(eq(positions.symbol, underlying));
        console.log(`order ${o.status}; nothing was bought and the position row is removed`);
        return;
      }
    }
    console.log("not filled yet: the order is still working and Rulebook shows it as pending. Options the bot cancels after its entry timeout.");
    return;
  }

  if (cmd === "close") {
    if (!rawSymbol) throw new Error("usage: close <TICKER>");
    const parsed = parseOcc(rawSymbol.toUpperCase());
    const underlying = parsed ? parsed.root : rawSymbol.toUpperCase();
    const pos = await db.query.positions.findFirst({ where: eq(positions.symbol, underlying) });
    if (!pos) throw new Error(`${underlying} is not a Rulebook position`);
    const sym = pos.contract ?? pos.symbol;
    // closeOne cancels any working order and sells (shares at market, options at the bid). Calling it again re-prices.
    const gone = async () => {
      for (let i = 0; i < 10; i++) {
        await sleep(2000);
        if (!(await alpaca.getPositions()).some((p) => p.symbol === sym)) return true;
      }
      return false;
    };
    const done = () => console.log(`${sym} is closed. Rulebook writes the trade row on its next tick (within a minute).`);
    for (let attempt = 1; attempt <= 2; attempt++) {
      console.log(await closeOne(underlying));
      if (await gone()) return done();
      console.log(`${sym} not filled after 20s (${attempt}/2)`);
    }
    // The option quote feed is indicative and can show a bid above the real one, so a limit there may never fill.
    const live = (await alpaca.getPositions()).find((p) => p.symbol === sym);
    if (!live) return done();
    const open = await alpaca.getOrders({ status: "open", symbols: [sym] });
    await Promise.all(open.map((o) => alpaca.cancelOrder(o.id).catch(() => undefined)));
    for (let i = 0; i < 8 && (await alpaca.getOrders({ status: "open", symbols: [sym] })).length; i++) await sleep(500);
    const order = await alpaca.submitOrder({
      symbol: sym, qty: live.qty, side: "sell", type: "market", time_in_force: "day",
      client_order_id: `aat-x-${pos.strategyId}-${underlying}-${Date.now()}`,
    });
    await db.update(positions).set({
      state: "closing", exitReason: "manual_close", exitSignalAt: new Date(),
      exitSignalPrice: Number(live.current_price), exitOrderId: order.id,
    }).where(eq(positions.symbol, underlying));
    console.log(`selling ${sym} x${live.qty} at market`);
    if (await gone()) return done();
    console.log(`${sym} is still open with a market sell working; check status.`);
    return;
  }

  throw new Error(`unknown command "${cmd}" (status | buy | close)`);
}

main().then(() => process.exit(0)).catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
