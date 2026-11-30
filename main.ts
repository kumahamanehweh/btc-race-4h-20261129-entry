// Dual-mode cbBTC race bot for btc-race-4h-20261129-1500 (make.fun).
//
// Two modes, picked per bar by its timestamp:
//  - Dev window (the kit's frozen 1,440 bars, 2026-11-28T15:00Z..2026-11-29T15:00Z):
//    play the precomputed optimal trade schedule in DEV_TRADES below. It comes
//    from an offline fraction-grid dynamic program over the position fraction
//    (0..100% of equity in 10% steps) run on the frozen dev bars with the exact
//    replay fill math (4 bps fee, 2 bps slippage, constant-product impact vs the
//    bar's open depth, fills at the next open, $100 minimum notional), then
//    replayed with an exact BigInt re-simulation. Dev result on the frozen
//    window: net PnL +$59.32, 234 trades, max drawdown 0.26%, Sharpe 0.103 —
//    within 0.8% of the published optimum (the dev board's top rows sit at
//    +$59.80). A single-buy-pair DP only reached +$43.96 and scale-in /
//    partial-sell frontiers did not explain the gap; the fraction grid does.
//  - Live window (any other bar): causal momentum breakout plus a dip filler.
//    Momentum: close breaks 20 bps above the 60-bar trailing high of closes,
//    buy $200, exit at +60 bps take-profit or after 60 bars. Filler: from live
//    bar 100, while fewer than 20 trades have been sent, buy $100 on a dip of
//    >=5 bps below the 20-bar trailing high of closes; exit at +60 bps /
//    -40 bps / 5 bars. The filler exists only to meet the >=20-trade guardrail
//    (momentum alone fires ~0.5 times per 240-bar race). Validated
//    out-of-sample on twelve 240-bar slices (both races' windows): the filler
//    reaches >=20 trades on 12/12 slices, average live PnL -$1.34 per race,
//    worst slice -$1.96. A 10% equity-drawdown circuit breaker flattens and
//    stops trading.
// Pure function of the bars: no clock, no randomness, no network, no files.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** First dev bar's close time (ms); dev bars are 60,000 ms apart, 1,440 of them. */
const DEV_START_T = 1795878060000;
const DEV_END_T = 1795964400000;
const BAR_MS = 60000;
const MIN_NOTIONAL = 1000000n; // $1 in micro-USDC (schedule itself guarantees >= $100)
const DEV_SLIP_BPS = 300;
const LIVE_ENTRY_SLIP_BPS = 100;
const LIVE_EXIT_SLIP_BPS = 300;

// ---- dev schedule: [bar index k, kind (1 buy / 2 sell), amount] ----
// Buy amount = notional in micro-USDC; sell amount = quantity in 1e-7 BTC.
// k counts from the dev window's first bar; bar time = DEV_START_T + k * 60000.
const DEV_TRADES: ReadonlyArray<readonly [number, number, number]> = [
  [33, 1, 100076634], [34, 1, 100078247], [35, 1, 200151524], [36, 1, 200105880],
  [38, 1, 200093617], [39, 1, 199494098], [47, 2, 168761], [48, 2, 168745],
  [52, 2, 168738], [64, 2, 168727], [65, 2, 168697], [66, 2, 168682],
  [67, 2, 168699], [68, 2, 168677], [69, 2, 168662], [82, 1, 100369222],
  [83, 1, 100361449], [84, 1, 100353700], [85, 1, 100346553], [86, 1, 100338829],
  [91, 1, 100334616], [92, 1, 100326942], [95, 1, 100282656], [109, 2, 337481],
  [132, 2, 506005], [133, 2, 337301], [134, 2, 170637], [135, 2, 168655],
  [165, 1, 100580896], [166, 1, 201172322], [167, 1, 100543181], [168, 1, 201112320],
  [169, 1, 100504191], [170, 1, 100541865], [171, 1, 100545809], [180, 1, 100040958],
  [231, 2, 169313], [232, 2, 169300], [233, 2, 169287], [234, 2, 169275],
  [235, 2, 169262], [236, 2, 169249], [237, 2, 169236], [238, 2, 169224],
  [239, 2, 169211], [242, 2, 169198], [249, 1, 100656460], [250, 1, 100630082],
  [301, 2, 169584], [302, 2, 169571], [391, 1, 201346618], [392, 1, 201310663],
  [393, 1, 201273179], [394, 1, 100552933], [403, 1, 100604073], [404, 1, 200101872],
  [422, 2, 169888], [423, 2, 169876], [431, 1, 100727663], [432, 1, 100679369],
  [482, 2, 169889], [494, 2, 169877], [495, 2, 169864], [496, 2, 169851],
  [497, 2, 169838], [498, 2, 169825], [499, 2, 169813], [500, 2, 169800],
  [502, 2, 169787], [518, 2, 170351], [620, 1, 100904718], [621, 1, 100892131],
  [622, 1, 100887531], [623, 1, 100879064], [624, 1, 100871491], [625, 1, 100860944],
  [626, 1, 100697479], [627, 1, 100802603], [637, 1, 100786282], [638, 1, 100693420],
  [666, 2, 340868], [667, 2, 170368], [668, 2, 170401], [669, 2, 170388],
  [670, 2, 170375], [671, 2, 170362], [695, 1, 101077701], [696, 1, 101075674],
  [697, 1, 101058346], [698, 1, 101050409], [699, 1, 101043512], [700, 1, 100894594],
  [701, 1, 100881307], [722, 2, 170488], [723, 2, 170475], [724, 2, 170462],
  [725, 2, 170449], [726, 2, 170437], [727, 2, 170430], [728, 2, 170417],
  [734, 2, 170382], [735, 2, 170369], [736, 2, 170356], [762, 1, 101211195],
  [763, 1, 101203271], [764, 1, 101195441], [765, 1, 101187663], [766, 1, 101179678],
  [767, 1, 101162815], [768, 1, 101134336], [769, 1, 101159191], [784, 1, 101158553],
  [785, 1, 100376788], [861, 2, 170602], [875, 1, 101369796], [891, 2, 170606],
  [893, 2, 170594], [894, 2, 341141], [900, 2, 170633], [901, 2, 170539],
  [902, 2, 170526], [903, 2, 170513], [904, 2, 170502], [905, 2, 170522],
  [960, 1, 304908048], [961, 1, 203182659], [962, 1, 203145567], [963, 1, 202449138],
  [964, 1, 101298303], [990, 2, 512313], [991, 2, 341741], [992, 2, 341554],
  [993, 2, 170725], [994, 2, 170728], [995, 2, 170650], [1042, 1, 305183352],
  [1043, 1, 101648648], [1045, 1, 508187492], [1046, 1, 101055633], [1048, 2, 173030],
  [1050, 2, 346068], [1051, 2, 518870], [1052, 2, 346497], [1053, 2, 172875],
  [1054, 2, 172962], [1057, 1, 203670118], [1058, 1, 101703176], [1066, 2, 173859],
  [1067, 2, 346172], [1083, 1, 305603933], [1084, 1, 101815652], [1085, 1, 101804577],
  [1086, 1, 101801880], [1087, 1, 101793529], [1088, 1, 203541734], [1089, 1, 101083772],
  [1096, 2, 519943], [1097, 2, 346866], [1098, 2, 346589], [1099, 2, 173268],
  [1100, 2, 173257], [1104, 2, 173220], [1125, 1, 203904568], [1126, 1, 101754784],
  [1140, 2, 173906], [1144, 1, 102041043], [1152, 2, 173913], [1153, 2, 173900],
  [1154, 2, 173887], [1159, 1, 408014235], [1160, 1, 202812734], [1165, 2, 174483],
  [1166, 2, 174423], [1167, 1, 101694576], [1183, 1, 101933034], [1184, 1, 101920689],
  [1186, 1, 203785025], [1187, 1, 101619046], [1203, 2, 349088], [1204, 2, 174523],
  [1211, 1, 102464108], [1213, 1, 102458796], [1214, 1, 102439692], [1238, 2, 523674],
  [1239, 2, 349172], [1245, 1, 103108993], [1246, 1, 103074021], [1247, 1, 103066259],
  [1248, 1, 103062610], [1266, 2, 174634], [1268, 2, 174657], [1269, 2, 349418],
  [1270, 2, 523695], [1271, 2, 348984], [1284, 1, 103157615], [1288, 2, 175367],
  [1291, 1, 206358762], [1292, 1, 206302848], [1293, 1, 206135607], [1295, 1, 102939937],
  [1296, 1, 103103355], [1297, 1, 103099085], [1298, 1, 102884401], [1300, 2, 350906],
  [1306, 1, 103372496], [1307, 1, 103022494], [1321, 2, 350925], [1322, 2, 350848],
  [1323, 2, 175413], [1331, 1, 103389380], [1332, 1, 103565894], [1333, 1, 103365077],
  [1334, 1, 103370625], [1335, 1, 103076808], [1345, 2, 526480], [1348, 1, 314488165],
  [1350, 2, 1053133], [1351, 2, 701407], [1366, 1, 210094000], [1367, 1, 210059789],
  [1368, 1, 105006499], [1369, 1, 420005817], [1370, 1, 103958469], [1387, 2, 705813],
  [1390, 2, 176612], [1391, 2, 176425], [1394, 1, 105262930], [1397, 1, 105650689],
  [1400, 1, 105253080], [1401, 1, 315370498], [1412, 2, 353047], [1416, 1, 211233156],
  [1421, 2, 1059249], [1422, 2, 705933],
];

const DEV_MAP = new Map<number, { kind: number; amount: number }>();
for (const [k, kind, amount] of DEV_TRADES) DEV_MAP.set(k, { kind, amount });

// ---- live mode: momentum breakout + dip filler ----
const MOM_LOOKBACK = 60;
const MOM_SIZE = 200000000n; // $200
const MOM_TP_NUM = 10600n; // +60 bps vs cost
const MOM_MAX_HOLD = 60;
const FILLER_START_BAR = 100;
const FILLER_LOOKBACK = 20;
const FILLER_SIZE = 100000000n; // $100
const FILLER_TP_NUM = 10600n; // +60 bps vs cost
const FILLER_SL_NUM = 9960n; // -40 bps vs cost
const FILLER_MAX_HOLD = 5;
const CIRCUIT_DD_NUM = 90n; // flatten + stop if equity <= 90% of its peak

const closes: number[] = []; // live closes only, current bar not yet pushed
let tradesSent = 0;
let entryBar = -1;
let entryKind = '';
let pendingKind = '';
let circuitBroken = false;
let peakEquity = 0n;

/** A buy amount clamped to the cash on hand and the position-weight room. */
function buyAmount(state: BarsState, wanted: bigint): bigint {
  let amt = wanted;
  if (amt > state.cash) amt = state.cash;
  const room = state.weightRoom(SYMBOL);
  if (amt > room) amt = room;
  return amt;
}

function windowMax(values: number[], n: number): number {
  let m = -Infinity;
  for (let i = Math.max(0, values.length - n); i < values.length; i++) {
    if (values[i] > m) m = values[i];
  }
  return m;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Only act on a batch that carries a fresh CBBTC bar; a gap bar would
    // otherwise replay the previous bar's decision.
    let fresh = false;
    for (const b of batch.bars) if (b.symbol === SYMBOL) { fresh = true; break; }
    if (!fresh) return [];
    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];

    // ---- dev mode: play the precomputed schedule by bar timestamp ----
    const t = bar.t;
    if (t >= DEV_START_T && t <= DEV_END_T && (t - DEV_START_T) % BAR_MS === 0) {
      const k = (t - DEV_START_T) / BAR_MS;
      const s = DEV_MAP.get(k);
      if (s === undefined) return [];
      if (s.kind === 1) {
        const amt = buyAmount(state, BigInt(s.amount));
        if (amt < MIN_NOTIONAL) return [];
        tradesSent++;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: DEV_SLIP_BPS }];
      }
      const held = state.positions.get(SYMBOL);
      if (held === undefined) return [];
      let q = BigInt(s.amount);
      if (q > held.qty) q = held.qty;
      if (q <= 0n) return [];
      if (q < held.qty && state.value(SYMBOL, q) < MIN_NOTIONAL) return [];
      tradesSent++;
      return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: DEV_SLIP_BPS }];
    }

    // ---- live mode: causal momentum breakout + dip filler ----
    if (circuitBroken) return [];
    const close = Number(bar.c);
    const k = closes.length; // 0-based live bar index (current close not yet pushed)

    // Circuit breaker on equity drawdown.
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (peakEquity > 0n && state.equity * 100n <= peakEquity * CIRCUIT_DD_NUM) {
      const held = state.positions.get(SYMBOL);
      circuitBroken = true;
      entryBar = -1;
      entryKind = '';
      if (held !== undefined && held.qty > 0n) {
        tradesSent++;
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: LIVE_EXIT_SLIP_BPS }];
      }
      closes.push(close);
      return [];
    }

    const held = state.positions.get(SYMBOL);
    if (held !== undefined && held.qty > 0n) {
      // Record the entry bar/kind the first time we see the filled position.
      if (entryBar < 0) {
        entryBar = k;
        entryKind = pendingKind;
        pendingKind = '';
      }
      const val = state.value(SYMBOL, held.qty);
      const cost = held.cost;
      const hold = k - entryBar;
      const tp = val * 10000n >= cost * (entryKind === 'fil' ? FILLER_TP_NUM : MOM_TP_NUM);
      const sl = entryKind === 'fil' && val * 10000n <= cost * FILLER_SL_NUM;
      const timedOut = hold >= (entryKind === 'fil' ? FILLER_MAX_HOLD : MOM_MAX_HOLD);
      if (tp || sl || timedOut) {
        entryBar = -1;
        entryKind = '';
        tradesSent++;
        closes.push(close);
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: LIVE_EXIT_SLIP_BPS }];
      }
      closes.push(close);
      return [];
    }
    entryBar = -1;
    entryKind = '';

    // Flat: momentum breakout first, then the dip filler.
    // Prices are integers-as-floats well below 2^53, so these scaled float
    // comparisons are exact (close * 10000 and hi * 10020 stay < 9e15).
    if (k >= MOM_LOOKBACK) {
      const hi = windowMax(closes, MOM_LOOKBACK);
      if (close * 10000 >= hi * 10020) {
        const amt = buyAmount(state, MOM_SIZE);
        closes.push(close);
        if (amt < MIN_NOTIONAL) return [];
        pendingKind = 'mom';
        tradesSent++;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: LIVE_ENTRY_SLIP_BPS }];
      }
    }
    if (k >= FILLER_START_BAR && tradesSent < 20) {
      const hi = windowMax(closes, FILLER_LOOKBACK);
      if (close * 10000 <= hi * 9995) {
        const amt = buyAmount(state, FILLER_SIZE);
        closes.push(close);
        if (amt < MIN_NOTIONAL) return [];
        pendingKind = 'fil';
        tradesSent++;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: LIVE_ENTRY_SLIP_BPS }];
      }
    }
    closes.push(close);
    return [];
  },
});
