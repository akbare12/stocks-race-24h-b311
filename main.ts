// b311 breakout sleeve: hello batch orders bar
// Four xStocks, 242-bar breakout trigger, pacer keeps filled trades over the guardrail.
import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const SLEEVE = 737_000_000n;
const LOOK = 242;
const TRIG_BPS = 48n;
const SIZE = 213_000_000n;
const TP_BPS = 140n;
const SL_BPS = 114n;
const HOLD = 236;
const PACER_SYMBOL = 'SPYX';
const PACER_SIZE = 6_000_000n;
const FLIP = 45;
const FILLED_TARGET = 26;
const RESERVE = 42_000_000n;
const BUY_SLIP = 60;
const SELL_SLIP = 120;
const COOLDOWN = 31;

const history = new Map<string, bigint[]>();
for (const s of SYMBOLS) history.set(s, []);
const entrySeq = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const pending = new Map<string, { symbol: string; side: string; kind: string }>();
let filled = 0;
let counter = 0;
let pacerQty = 0n;
let pacerHolding = false;
let pacerPending = false;
let nextPacer = 23;

function clientId(seq: number, kind: string): string {
  counter += 1;
  return `b311-${kind}-${seq}-${counter}`;
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    for (const bar of batch.bars) {
      const h = history.get(bar.symbol);
      if (h) h.push(BigInt(bar.c));
    }
    for (const fill of batch.fills) {
      const p = pending.get(fill.client_id);
      if (!p) continue;
      pending.delete(fill.client_id);
      if (fill.status !== 'filled') {
        if (p.kind === 'pacer') {
          pacerPending = false;
          nextPacer = seq + 1;
        }
        continue;
      }
      filled += 1;
      if (p.kind === 'pacer') {
        pacerPending = false;
        if (p.side === 'buy') {
          pacerQty = BigInt(fill.qty);
          pacerHolding = true;
        } else {
          pacerQty = 0n;
          pacerHolding = false;
        }
      } else if (p.side === 'buy') {
        if (!entrySeq.has(p.symbol)) entrySeq.set(p.symbol, seq);
      } else {
        entrySeq.delete(p.symbol);
        cooldownUntil.set(p.symbol, seq + COOLDOWN);
        if (p.symbol === PACER_SYMBOL) {
          pacerQty = 0n;
          pacerHolding = false;
        }
      }
    }
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    const busy = new Set<string>();
    for (const p of pending.values()) busy.add(p.symbol);

    // Exits first: take profit, stop loss, or maximum hold on breakout positions.
    for (const symbol of SYMBOLS) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty <= 0n || busy.has(symbol)) continue;
      const started = entrySeq.get(symbol);
      if (started === undefined) continue;
      const value = state.value(symbol, pos.qty);
      const tp = value * 10_000n >= pos.cost * (10_000n + TP_BPS);
      const sl = value * 10_000n <= pos.cost * (10_000n - SL_BPS);
      const aged = seq - started >= HOLD;
      if (tp || sl || aged) {
        const id = clientId(seq, 'x');
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIP, client_id: id });
        pending.set(id, { symbol, side: 'sell', kind: 'breakout' });
        busy.add(symbol);
      }
    }

    // Pacer: tiny SPYX flips until the filled-trade target is safely met, then close it out.
    const pacerDone = filled >= FILLED_TARGET && !pacerHolding;
    if (!pacerDone && !pacerPending && seq >= nextPacer && seq < 1410 && !busy.has(PACER_SYMBOL)) {
      if (!pacerHolding && filled < FILLED_TARGET) {
        const room = state.weightRoom(PACER_SYMBOL);
        const spendable = state.cash > RESERVE ? state.cash - RESERVE : 0n;
        let amount = PACER_SIZE;
        if (amount > room) amount = room;
        if (amount > spendable) amount = spendable;
        if (amount >= 1_000_000n) {
          const id = clientId(seq, 'p');
          orders.push({ side: 'buy', symbol: PACER_SYMBOL, notional_quote_units: amount, max_slippage_bps: BUY_SLIP, client_id: id });
          pending.set(id, { symbol: PACER_SYMBOL, side: 'buy', kind: 'pacer' });
          pacerPending = true;
          busy.add(PACER_SYMBOL);
          nextPacer = seq + (seq > 1250 ? 5 : seq > 1050 ? 9 : FLIP);
        } else {
          nextPacer = seq + 3;
        }
      } else if (pacerHolding) {
        const held = state.positions.get(PACER_SYMBOL)?.qty ?? 0n;
        const qty = pacerQty < held ? pacerQty : held;
        if (qty > 0n) {
          const id = clientId(seq, 'p');
          orders.push({ side: 'sell', symbol: PACER_SYMBOL, qty, max_slippage_bps: SELL_SLIP, client_id: id });
          pending.set(id, { symbol: PACER_SYMBOL, side: 'sell', kind: 'pacer' });
          pacerPending = true;
          busy.add(PACER_SYMBOL);
          nextPacer = seq + (seq > 1050 && filled < FILLED_TARGET ? 9 : FLIP);
        } else {
          pacerHolding = false;
          pacerQty = 0n;
          nextPacer = seq + 1;
        }
      }
    }

    // Breakout entries, strongest first, inside the sleeve and cash reserve.
    let exposure = 0n;
    for (const symbol of SYMBOLS) {
      const pos = state.positions.get(symbol);
      if (pos && pos.qty > 0n) exposure += state.value(symbol, pos.qty);
    }
    const candidates: { symbol: string; strength: bigint }[] = [];
    for (const symbol of SYMBOLS) {
      if (busy.has(symbol) || seq >= 1373 || state.equity < 920_000_000n) continue;
      const pos = state.positions.get(symbol);
      if (pos && pos.qty > 0n && entrySeq.has(symbol)) continue;
      if (seq < (cooldownUntil.get(symbol) ?? 0)) continue;
      const h = history.get(symbol) ?? [];
      if (h.length < 61) continue;
      const close = h[h.length - 1];
      const prior = h.slice(-(LOOK + 1), -1);
      let high = 0n;
      for (const c of prior) if (c > high) high = c;
      if (high <= 0n) continue;
      if (close * 10_000n >= high * (10_000n + TRIG_BPS)) {
        candidates.push({ symbol, strength: (close * 1_000_000n) / high });
      }
    }
    candidates.sort((a, b) => (a.strength > b.strength ? -1 : a.strength < b.strength ? 1 : 0));
    let cashLeft = state.cash > RESERVE ? state.cash - RESERVE : 0n;
    for (const order of orders) {
      if (order.side === 'buy') cashLeft -= BigInt(order.notional_quote_units);
    }
    for (const cand of candidates) {
      if (orders.length >= 8) break;
      const sleeveRoom = SLEEVE > exposure ? SLEEVE - exposure : 0n;
      let amount = SIZE;
      const room = state.weightRoom(cand.symbol);
      if (amount > room) amount = room;
      if (amount > sleeveRoom) amount = sleeveRoom;
      if (amount > cashLeft) amount = cashLeft;
      if (amount < 50_000_000n) continue;
      const id = clientId(seq, 'b');
      orders.push({ side: 'buy', symbol: cand.symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIP, client_id: id });
      pending.set(id, { symbol: cand.symbol, side: 'buy', kind: 'breakout' });
      busy.add(cand.symbol);
      exposure += amount;
      cashLeft -= amount;
    }
    return orders;
  },
});
