// Meridian FX: a small, flat-by-the-cut mean-reversion bot for predicted-forex-week-01.
// Node 22+, standard library only. Runs on your own machine against https://api.predicted.gg.
//
// What it does, once every 60 seconds:
//   1. reads the account, the open positions, new fills and (every 30 min) the fx instrument list;
//   2. reads Kraken's public bid/ask and 5-minute bars (no key) for the Kraken-listed US dollar
//      pairs, and for EUR-GBP.MASSIVE_FX through Kraken's own EUR/GBP book;
//   3. fades stretched moves: when a pair's mid sits >= 2 standard deviations from its 12-hour
//      mean, the spread is tight and the move has started to turn, it opens a small position
//      (3% of equity a pair, 20% in all, 9% net US dollar exposure) against it;
//   4. closes when the price is back near its mean, on a 60 bp stop, after 8 hours, before the
//      5:00 pm New York cut every day (so nothing is held through the pause, the financing or
//      the New Year close), and when the day's loss reaches 0.15% of equity;
//   5. keeps the fill count on pace with minimum-size orders only when the strategy itself has
//      traded too little that day.
//
// Every order carries client_order_id "mf1.<RACE_COMMIT8>.<n>", n strictly increasing across
// restarts (kept in node/state.json and checked against the orders predicted.gg already has).
//
// Environment:
//   CT_API_KEY        API key of the bound predicted.gg agent (required; never commit it)
//   RACE_COMMIT8      first 8 hex characters of the submitted commit (required unless DRY_RUN=1)
//   DRY_RUN=1         read everything, print the orders it would send, send none, write no state
//   PREDICTED_API_URL base URL (default https://api.predicted.gg; CT_API_URL also read)
//   TRADE_SYMBOLS     optional comma list limiting the pairs (default: the universe above)
//   RISK_SCALE        multiplies every size and the day loss limit (default 1, from 0.1 to 5)
//   MAX_LOOPS         stop after this many loops (testing); LOOP_SEC loop period (default 60)

import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = join(HERE, 'state.json');
const ASSET_CLASS = 'fx';
const TAG_RE = /^mf1\.[0-9a-f]{8}\.(\d+)$/;
const RACE_END_MS = Date.parse('2027-01-04T22:00:00Z');
const LONG_CLOSE_START_MS = Date.parse('2026-12-31T22:00:00Z');
const LONG_CLOSE_END_MS = Date.parse('2027-01-03T22:00:00Z');

// ---- risk and signal settings (fractions of equity unless said otherwise) ----
// RISK_SCALE multiplies every size below (default 1; 0.1 to 5). At 5 the book is still unlevered.
const RISK_SCALE = Math.min(5, Math.max(0.1, Number(process.env.RISK_SCALE) || 1));
const CFG = {
  trancheFrac: 0.03 * RISK_SCALE, // one order opens this much
  maxPosFrac: 0.03 * RISK_SCALE, // per pair
  maxGrossFrac: 0.2 * RISK_SCALE, // all pairs together
  maxNetUsdFrac: 0.09 * RISK_SCALE, // net US dollar exposure, long or short
  dayLossFrac: 0.0015 * RISK_SCALE, // flatten and stop for the day at this loss
  barMinutes: 5,
  lookbackBars: 144, // 12 hours of 5-minute closes
  zEntry: 2.0,
  zAdd: 3.0,
  zExit: 0.4,
  minDevBp: 6, // the stretch must also be at least this many basis points
  spreadMult: 8, // ... and at least this many spreads
  maxSpreadBp: 1.5, // no entry through a wider spread
  stopBp: 60, // adverse move from the average cost
  maxHoldMs: 8 * 3600_000,
  addGapMs: 20 * 60_000,
  exitCooldownMs: 15 * 60_000,
  stopCooldownMs: 3 * 3600_000,
  orderSettleMs: 90_000, // wait for a sent order to show in positions
  dustUsd: 100, // a position under this is a pacing crumb, not a trade
  fillTarget: 16, // fills wanted over the race (the gate is 10)
  fillsPerDay: 4,
  microGapMs: 10 * 60_000,
};

const DRY = process.env.DRY_RUN === '1';
const BASE_URL = (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
const LOOP_MS = Math.max(5, Number(process.env.LOOP_SEC) || 60) * 1000;
const MAX_LOOPS = Number(process.env.MAX_LOOPS) || 0;

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

// ---------------------------------------------------------------- HTTP (never throws)

let backoffUntil = 0;

/** One predicted.gg call. Answers { ok, status, data, code, reason, message }; never throws. */
async function api(apiKey, path, { method = 'GET', body } = {}) {
  if (Date.now() < backoffUntil) {
    return { ok: false, status: 0, code: 'backoff', message: `waiting out Retry-After for ${Math.ceil((backoffUntil - Date.now()) / 1000)}s` };
  }
  let res;
  let text = '';
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
      headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    });
    text = await res.text();
  } catch (err) {
    return { ok: false, status: 0, code: 'network', message: String(err?.message ?? err) };
  }
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (res.ok) return { ok: true, status: res.status, data };
  if (res.status === 429 || res.status === 503) {
    const ra = Number(res.headers.get('retry-after'));
    const waitSec = Math.min(120, Number.isFinite(ra) && ra > 0 ? ra : 15);
    backoffUntil = Date.now() + waitSec * 1000;
  }
  return {
    ok: false,
    status: res.status,
    code: data?.code ?? `http_${res.status}`,
    reason: data?.details?.reason ?? '',
    message: (data?.message ?? text ?? '').slice(0, 300),
    details: data?.details,
  };
}

async function publicJson(url) {
  try {
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return { ok: false, message: `HTTP ${res.status}` };
    return { ok: true, data: await res.json() };
  } catch (err) {
    return { ok: false, message: String(err?.message ?? err) };
  }
}

// ---------------------------------------------------------------- state (order counter and per-pair notes)

function loadState() {
  try {
    const s = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
    if (s && typeof s === 'object' && Number.isSafeInteger(s.n) && s.n >= 0) {
      return { n: s.n, sym: s.sym ?? {}, day: s.day ?? null, fillSeq: s.fillSeq ?? 0, fills: s.fills ?? 0, lastMicroAt: s.lastMicroAt ?? 0, fresh: false };
    }
  } catch {
    // no state yet, or unreadable: start over below
  }
  return { n: 0, sym: {}, day: null, fillSeq: 0, fills: 0, lastMicroAt: 0, fresh: true };
}

function saveState(state) {
  if (DRY) return;
  try {
    const { fresh, ...keep } = state;
    const tmp = `${STATE_PATH}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(keep)}\n`, 'utf8');
    renameSync(tmp, STATE_PATH);
  } catch (err) {
    log(`WARN state not saved: ${err.message}`);
  }
}

const symState = (state, symbol) => (state.sym[symbol] ??= {});

/** The next order tag. The counter is written to disk before the order leaves. */
function nextTag(ctx) {
  ctx.state.n += 1;
  saveState(ctx.state);
  return `mf1.${ctx.commit8}.${ctx.state.n}`;
}

/** Lifts the counter above every tagged order predicted.gg already holds for this agent. */
async function syncCounter(ctx) {
  let maxSeen = 0;
  let before = null;
  for (let page = 0; page < 10; page += 1) {
    const r = await api(ctx.apiKey, `/v1/orders?limit=500${before ? `&before=${before}` : ''}`);
    if (!r.ok) {
      log(`WARN could not read past orders (${r.code}): ${r.message}`);
      // No state file and no order list: the clock is above any counter a past run used.
      if (ctx.state.fresh) ctx.state.n = Math.max(ctx.state.n, Math.floor(Date.now() / 1000));
      break;
    }
    for (const o of r.data?.items ?? []) {
      const m = TAG_RE.exec(String(o.client_order_id ?? ''));
      if (m) maxSeen = Math.max(maxSeen, Number(m[1]));
    }
    if (!r.data?.has_more || !r.data?.next_cursor) break;
    before = r.data.next_cursor;
  }
  if (maxSeen > ctx.state.n) ctx.state.n = maxSeen;
  ctx.state.fresh = false;
  saveState(ctx.state);
  log(`order counter starts after n=${ctx.state.n}`);
}

// ---------------------------------------------------------------- clock rules (UTC; New York is UTC-5 through the race)

const minuteOfDay = (ms) => {
  const d = new Date(ms);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};
/** The trading day a moment belongs to: it rolls at 22:00 UTC (5:00 pm New York). */
const sessionDay = (ms) => new Date(ms + 2 * 3600_000).toISOString().slice(0, 10);

function marketPhase(ms) {
  const dow = new Date(ms).getUTCDay(); // 0 Sunday .. 6 Saturday
  const m = minuteOfDay(ms);
  const cut = 22 * 60;
  if (ms >= RACE_END_MS - 6 * 60_000) return 'over';
  if (ms >= LONG_CLOSE_START_MS - 6 * 60_000 && ms < LONG_CLOSE_END_MS + 16 * 60_000) return 'closed';
  if (dow === 6 || (dow === 5 && m >= cut - 6) || (dow === 0 && m < cut + 16)) return 'closed';
  if (m >= cut - 6 && m < cut + 16) return 'pause'; // 21:54 - 22:16
  if (m >= cut - 40 && m < cut - 6) return 'flatten'; // 21:20 - 21:54: close what is open
  if (m >= cut - 90 && m < cut - 40) return 'no_entry'; // 20:30 - 21:20: manage only
  if (m >= cut + 16 && m < cut + 30) return 'no_entry'; // 22:16 - 22:30: let the spreads settle
  if (dow === 0) return 'no_entry'; // Sunday's reopening: the mean still comes from thin weekend bars
  return 'open';
}

// ---------------------------------------------------------------- market data (Kraken public API)

const krakenPair = (symbol) => symbol.split('.')[0]; // "EUR-USD"

async function fetchTickers(symbols) {
  const out = new Map();
  if (symbols.length === 0) return out;
  const query = symbols.map((s) => krakenPair(s).replace('-', '')).join(',');
  const r = await publicJson(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`);
  if (!r.ok || !r.data?.result) {
    log(`WARN Kraken ticker failed: ${r.message ?? (r.data?.error ?? []).join(', ')}`);
    return out;
  }
  for (const symbol of symbols) {
    const t = r.data.result[krakenPair(symbol).replace('-', '/')];
    const ask = Number(t?.a?.[0]);
    const bid = Number(t?.b?.[0]);
    if (ask > 0 && bid > 0 && ask >= bid) {
      const mid = (ask + bid) / 2;
      out.set(symbol, { bid, ask, mid, spreadBp: ((ask - bid) / mid) * 1e4 });
    }
  }
  return out;
}

/** Closed 5-minute closes for one pair, oldest first; refreshed once a bar. */
async function refreshBars(ctx, symbol) {
  const cached = ctx.bars.get(symbol);
  if (cached && Date.now() - cached.at < CFG.barMinutes * 60_000) return cached.closes;
  const pair = krakenPair(symbol).replace('-', '');
  const r = await publicJson(`https://api.kraken.com/0/public/OHLC?assetVersion=1&pair=${pair}&interval=${CFG.barMinutes}`);
  const rows = r.ok ? r.data?.result?.[krakenPair(symbol).replace('-', '/')] : null;
  if (!Array.isArray(rows) || rows.length < CFG.lookbackBars + 2) {
    log(`WARN ${symbol} bars unavailable: ${r.message ?? (r.data?.error ?? []).join(', ') ?? 'too few'}`);
    // Bars up to 20 minutes old still describe a 6-hour mean well enough to manage a position.
    return cached && Date.now() - cached.at < 20 * 60_000 ? cached.closes : null;
  }
  const closes = rows.slice(0, -1).map((row) => Number(row[4])).filter((c) => c > 0); // the last row is the bar still forming
  const lastBarEnd = (Number(rows[rows.length - 2][0]) + CFG.barMinutes * 60) * 1000;
  if (Date.now() - lastBarEnd > 15 * 60_000) {
    log(`WARN ${symbol} bars are stale (${new Date(lastBarEnd).toISOString()})`);
    return null;
  }
  ctx.bars.set(symbol, { at: Date.now(), closes });
  return closes;
}

function signalFor(closes, mid) {
  const win = closes.slice(-CFG.lookbackBars);
  if (win.length < CFG.lookbackBars) return null;
  const mean = win.reduce((a, b) => a + b, 0) / win.length;
  const sd = Math.sqrt(win.reduce((a, b) => a + (b - mean) ** 2, 0) / (win.length - 1));
  if (!(sd > 0) || !(mean > 0)) return null;
  return { mean, sd, z: (mid - mean) / sd, devBp: ((mid - mean) / mean) * 1e4 };
}

// ---------------------------------------------------------------- sizing helpers

/**
 * US dollars one unit of the base currency is worth: the price for XXX-USD, one dollar for
 * USD-XXX, and for a cross (EUR-GBP) the base currency's own dollar price from `tickers`.
 */
function unitUsd(symbol, price, tickers) {
  const [base, quote] = krakenPair(symbol).split('-');
  if (quote === 'USD') return price > 0 ? price : null;
  if (base === 'USD') return 1;
  const baseUsd = tickers?.get(`${base}-USD.KRAKEN`)?.mid;
  return baseUsd > 0 ? baseUsd : null;
}
/** +1 when a long in the pair is long US dollars (USD-XXX), -1 when short them (XXX-USD), 0 for a cross. */
function usdSign(symbol) {
  const [base, quote] = krakenPair(symbol).split('-');
  if (base === 'USD') return 1;
  return quote === 'USD' ? -1 : 0;
}

/**
 * Pairs traded on MASSIVE_FX with Kraken's book of the same pair as the price to read the
 * signal from. Only pairs Kraken quotes tightly belong here (its yen books are far too wide).
 */
const PROXY_SYMBOLS = ['EUR-GBP.MASSIVE_FX'];
function inUniverse(symbol, listed) {
  if (/^[A-Z]{3}-[A-Z]{3}\.KRAKEN$/.test(symbol)) return krakenPair(symbol).includes('USD');
  return PROXY_SYMBOLS.includes(symbol) && !listed.has(`${krakenPair(symbol)}.KRAKEN`);
}

function floorQty(qty, inst) {
  const step = Math.max(num(inst.qty_increment), 0.01);
  const q = Math.floor(qty / step + 1e-9) * step;
  const decimals = step >= 1 ? 0 : 2;
  return q.toFixed(decimals);
}

// ---------------------------------------------------------------- orders

/** Sends one market order (or prints it in a dry run). Answers true when it was accepted. */
async function sendOrder(ctx, symbol, side, qtyText, why) {
  const ss = symState(ctx.state, symbol);
  if (DRY) {
    ctx.dryN += 1;
    const preview = { client_order_id: `mf1.${ctx.commit8}.${ctx.state.n + ctx.dryN}`, symbol, asset_class: ASSET_CLASS, side, type: 'market', qty: qtyText, time_in_force: 'gtc' };
    log(`DRY_RUN would POST /v1/orders ${JSON.stringify(preview)}  (${why})`);
    return false;
  }
  if (Date.now() < backoffUntil) {
    // The venue asked us to wait (429/503 Retry-After): no order, no tag used, try next loop.
    log(`order held back, waiting out Retry-After: ${side} ${qtyText} ${symbol} (${why})`);
    return false;
  }
  const order = { client_order_id: nextTag(ctx), symbol, asset_class: ASSET_CLASS, side, type: 'market', qty: qtyText, time_in_force: 'gtc' };
  ss.lastOrderAt = Date.now();
  saveState(ctx.state);
  let r = await api(ctx.apiKey, '/v1/orders', { method: 'POST', body: order });
  if (!r.ok && r.code === 'signing_unavailable') {
    // The same order, sent again, is taken by another server (the id makes the repeat safe).
    backoffUntil = 0;
    await sleep(1500);
    r = await api(ctx.apiKey, '/v1/orders', { method: 'POST', body: order });
  }
  if (!r.ok) {
    log(`ORDER REFUSED ${side} ${qtyText} ${symbol} id=${order.client_order_id}: ${r.status} ${r.code}${r.reason ? `/${r.reason}` : ''} ${r.message} (${why})`);
    const reason = `${r.code} ${r.reason}`;
    // Closed session or a cap: leave the pair alone for a while instead of asking every minute.
    if (/session_closed|market_closed|volume_cap|size_cap|close_only|not_tradable/.test(reason)) ss.blockedUntil = Date.now() + 10 * 60_000;
    saveState(ctx.state);
    return false;
  }
  const o = r.data?.order ?? {};
  log(`ORDER ${side} ${qtyText} ${symbol} id=${order.client_order_id} order=${o.id ?? ''} status=${o.status ?? 'accepted'} (${why})`);
  return true;
}

// ---------------------------------------------------------------- reads

async function loadInstruments(ctx) {
  if (ctx.instruments && Date.now() - ctx.instrumentsAt < 30 * 60_000) return;
  const map = new Map();
  let cursor = '';
  for (let page = 0; page < 10; page += 1) {
    const r = await api(ctx.apiKey, `/v1/instruments?asset_class=${ASSET_CLASS}&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    if (!r.ok) {
      log(`WARN instruments not read (${r.code}): ${r.message}`);
      return; // keep the list we had
    }
    for (const i of r.data?.items ?? []) if (i.asset_class === ASSET_CLASS) map.set(i.symbol, i);
    if (!r.data?.has_more || !r.data?.next_cursor) break;
    cursor = r.data.next_cursor;
  }
  if (map.size === 0) return;
  ctx.instruments = map;
  ctx.instrumentsAt = Date.now();
  const wanted = ctx.onlySymbols;
  ctx.universe = [...map.values()]
    .filter((i) => inUniverse(i.symbol, map))
    .filter((i) => !wanted || wanted.includes(i.symbol))
    .map((i) => i.symbol)
    .sort();
  log(`instruments: ${map.size} fx listed, trading universe ${ctx.universe.join(', ') || '(none)'}`);
  for (const s of ctx.universe) {
    const i = map.get(s);
    log(`  ${s} min_qty=${i.min_qty} qty_increment=${i.qty_increment} price_increment=${i.price_increment} tradable=${i.tradable} close_only=${i.close_only} status=${i.status}`);
  }
}

/** Reads the fills since the last one seen: counts the fx ones and prints each. */
async function pollFills(ctx) {
  const { state } = ctx;
  const today = sessionDay(Date.now());
  for (let page = 0; page < 5; page += 1) {
    const r = await api(ctx.apiKey, `/v1/fills?after=${state.fillSeq}&limit=500`);
    if (!r.ok) {
      if (r.code !== 'backoff') log(`WARN fills not read (${r.code}): ${r.message}`);
      return;
    }
    for (const f of r.data?.items ?? []) {
      state.fillSeq = Math.max(state.fillSeq, num(f.seq));
      if (f.asset_class !== ASSET_CLASS) continue;
      state.fills += 1;
      const day = sessionDay(Date.parse(f.filled_at) || Date.now());
      if (state.day && day === state.day.key) state.day.fills = (state.day.fills ?? 0) + 1;
      log(`FILL ${f.side} ${f.qty} ${f.symbol} @ ${f.price} fees=${f.fees} quote=${f.quote?.bid}/${f.quote?.ask} at=${f.filled_at} (fx fills: ${state.fills}, ${day === today ? 'today' : day})`);
    }
    if (r.data?.next_cursor) state.fillSeq = Math.max(state.fillSeq, num(r.data.next_cursor));
    if (!r.data?.has_more) break;
  }
}

// ---------------------------------------------------------------- one loop

async function step(ctx) {
  const { state } = ctx;
  const now = Date.now();
  ctx.dryN = 0;

  await loadInstruments(ctx);
  const [accR, posR, clockR] = await Promise.all([api(ctx.apiKey, '/v1/account'), api(ctx.apiKey, '/v1/positions'), api(ctx.apiKey, '/v1/clock')]);
  if (!accR.ok || !posR.ok) {
    log(`skip loop: account ${accR.ok ? 'ok' : `${accR.code} ${accR.message}`}, positions ${posR.ok ? 'ok' : `${posR.code} ${posR.message}`}`);
    return;
  }
  const equity = num(accR.data?.equity);
  if (!(equity > 0)) {
    log('skip loop: equity not readable');
    return;
  }
  if (!ctx.instruments || ctx.universe.length === 0) {
    log('skip loop: no fx instruments to trade');
    return;
  }

  // The trading day: its opening equity is the mark the daily loss limit is read from.
  const dayKey = sessionDay(now);
  if (!state.day || state.day.key !== dayKey) {
    state.day = { key: dayKey, startEquity: equity, halted: false, fills: 0 };
    log(`new trading day ${dayKey}: opening equity ${equity.toFixed(2)}`);
  }
  await pollFills(ctx);

  const dayPnl = equity - state.day.startEquity;
  if (!state.day.halted && dayPnl <= -CFG.dayLossFrac * state.day.startEquity) {
    state.day.halted = true;
    log(`DAY LOSS LIMIT: ${dayPnl.toFixed(2)} on the day; closing everything and standing aside until the next trading day`);
  }

  let phase = marketPhase(now);
  const fxClock = (clockR.data?.classes ?? []).find((c) => c.asset_class === ASSET_CLASS);
  if (clockR.ok && fxClock && fxClock.takes_market_orders === false && (phase === 'open' || phase === 'no_entry' || phase === 'flatten')) {
    phase = 'closed'; // the venue's own clock wins when it says no
  }

  const positions = new Map();
  for (const p of posR.data?.items ?? []) {
    if (p.asset_class === ASSET_CLASS && num(p.qty) !== 0) positions.set(p.symbol, p);
  }
  const tickers = await fetchTickers(ctx.universe);

  // Exposure as it stands, in US dollars.
  let gross = 0;
  let netUsd = 0;
  const posUsd = new Map();
  for (const [symbol, p] of positions) {
    const px = tickers.get(symbol)?.mid || num(p.mark_price) || num(p.avg_cost);
    const unit = unitUsd(symbol, px, tickers) ?? (Math.abs(num(p.market_value) / num(p.qty)) || 0);
    const usd = num(p.qty) * unit; // signed by the position's direction
    posUsd.set(symbol, usd);
    gross += Math.abs(usd);
    netUsd += usd * usdSign(symbol);
  }
  log(
    `equity=${equity.toFixed(2)} day=${dayKey} dayPnl=${dayPnl.toFixed(2)} phase=${phase}${state.day.halted ? ' HALTED' : ''} gross=${gross.toFixed(0)} (${((gross / equity) * 100).toFixed(2)}%) netUSD=${netUsd.toFixed(0)} positions=${positions.size} fxFills=${state.fills} today=${state.day.fills ?? 0} swap=${accR.data?.fx_swap_total ?? '?'} fees=${accR.data?.fees_total ?? '?'}${DRY ? ' [DRY_RUN]' : ''}`,
  );
  for (const [symbol, p] of positions) {
    log(`  position ${symbol} qty=${p.qty} avg_cost=${p.avg_cost} mark=${p.mark_price ?? '-'} upnl=${p.unrealized_pnl ?? '-'} usd=${(posUsd.get(symbol) ?? 0).toFixed(0)}`);
  }

  if (phase === 'closed' || phase === 'pause' || phase === 'over') {
    saveState(state);
    return; // no order is taken now
  }

  const mustFlatten = phase === 'flatten' || state.day.halted;
  const closeOf = (p) => ({ side: num(p.qty) > 0 ? 'sell' : 'buy', qty: String(p.qty).replace(/^-/, '') });

  // A position in a pair outside the universe (it left the list, say) is only ever closed.
  for (const [symbol, p] of positions) {
    if (ctx.universe.includes(symbol)) continue;
    const ss = symState(state, symbol);
    if (mustFlatten && now - (ss.lastOrderAt ?? 0) > CFG.orderSettleMs && now >= (ss.blockedUntil ?? 0)) {
      const c = closeOf(p);
      await sendOrder(ctx, symbol, c.side, c.qty, 'flatten a pair outside the universe');
    }
  }

  const candidates = []; // entries wanted this loop, strongest stretch first
  const flatTight = []; // flat pairs with a tight spread, for a pacing order
  let dustClose = null;

  for (const symbol of ctx.universe) {
    const inst = ctx.instruments.get(symbol);
    const ss = symState(state, symbol);
    const tk = tickers.get(symbol);
    const p = positions.get(symbol);
    const qty = p ? num(p.qty) : 0;
    const settling = now - (ss.lastOrderAt ?? 0) < CFG.orderSettleMs;
    const blocked = now < (ss.blockedUntil ?? 0);
    if (!p && ss.entryAt) delete ss.entryAt;

    if (!tk) {
      log(`  ${symbol} no quote this loop${p ? ' (position held, not managed without a price)' : ''}`);
      // Without a quote a position is still closed for the cut or the loss limit.
      if (p && mustFlatten && !settling && !blocked) {
        const c = closeOf(p);
        await sendOrder(ctx, symbol, c.side, c.qty, 'flatten without a quote');
      }
      continue;
    }
    const closes = await refreshBars(ctx, symbol);
    const sig = closes ? signalFor(closes, tk.mid) : null;
    // The z of the loop before, to see the move turn; one older than three minutes says nothing.
    const zPrev = now - (ss.zAt ?? 0) <= 3 * 60_000 ? ss.z : undefined;
    if (sig) {
      ss.z = sig.z;
      ss.zAt = now;
    } else {
      delete ss.z;
      delete ss.zAt;
    }
    const usd = posUsd.get(symbol) ?? 0;
    const isDust = p && Math.abs(usd) < CFG.dustUsd;
    log(
      `  ${symbol} bid=${tk.bid} ask=${tk.ask} spread=${tk.spreadBp.toFixed(2)}bp ${sig ? `mean=${sig.mean.toFixed(5)} z=${sig.z.toFixed(2)} dev=${sig.devBp.toFixed(1)}bp sd=${((sig.sd / sig.mean) * 1e4).toFixed(1)}bp` : 'no signal'} pos=${qty}${settling ? ' settling' : ''}${blocked ? ' blocked' : ''}`,
    );
    if (settling || blocked) continue;

    // ---- manage what is open
    if (p) {
      if (!ss.entryAt) ss.entryAt = Date.parse(p.opened_at) || now;
      const c = closeOf(p);
      // What it would close at: the venue's own mark for a pair read through a proxy, else Kraken's touch.
      const ownMark = symbol.endsWith('.KRAKEN') ? 0 : num(p.mark_price);
      const touch = ownMark > 0 ? ownMark : qty > 0 ? tk.bid : tk.ask;
      const avg = num(p.avg_cost);
      const moveBp = avg > 0 ? ((touch - avg) / avg) * 1e4 * Math.sign(qty) : 0;
      let why = '';
      if (mustFlatten) why = state.day.halted ? 'day loss limit' : 'flat before the 5 pm New York cut';
      else if (isDust) {
        if (!dustClose) dustClose = { symbol, ...c };
        continue;
      } else if (moveBp <= -CFG.stopBp) why = `stop: ${moveBp.toFixed(1)}bp against`;
      else if (now - ss.entryAt > CFG.maxHoldMs) why = 'held 8 hours';
      else if (sig && ((qty > 0 && sig.z >= -CFG.zExit) || (qty < 0 && sig.z <= CFG.zExit))) why = `back at the mean: z=${sig.z.toFixed(2)}, ${moveBp.toFixed(1)}bp`;
      if (why) {
        await sendOrder(ctx, symbol, c.side, c.qty, `close: ${why}`);
        ss.cooldownUntil = now + (why.startsWith('stop') ? CFG.stopCooldownMs : CFG.exitCooldownMs);
        continue;
      }
    } else if (tk.spreadBp <= CFG.maxSpreadBp && inst.tradable && !inst.close_only && inst.status === 'active') {
      flatTight.push({ symbol, spreadBp: tk.spreadBp });
    }

    // ---- look for an entry or an add
    if (phase !== 'open' || state.day.halted || !sig) continue;
    if (!inst.tradable || inst.close_only || inst.status !== 'active') continue;
    if (now < (ss.cooldownUntil ?? 0)) continue;
    if (tk.spreadBp > CFG.maxSpreadBp) continue;
    const absZ = Math.abs(sig.z);
    const dir = sig.z > 0 ? -1 : 1; // fade the stretch
    const stretched = Math.abs(sig.devBp) >= Math.max(CFG.minDevBp, CFG.spreadMult * tk.spreadBp);
    const turning = zPrev !== undefined && Math.abs(zPrev) - absZ >= 0.05 && Math.sign(zPrev) === Math.sign(sig.z);
    if (!stretched || !turning) continue;
    if (p && !isDust) {
      if (Math.sign(qty) !== dir || absZ < CFG.zAdd) continue;
      if (now - (ss.lastOrderAt ?? 0) < CFG.addGapMs) continue;
      if (Math.abs(usd) >= 0.8 * CFG.maxPosFrac * equity) continue;
    } else {
      if (absZ < CFG.zEntry) continue;
      if (p && Math.sign(qty) !== dir) continue; // an opposite crumb is closed first by the pacing rule
    }
    candidates.push({ symbol, dir, absZ, tk, inst, usd, why: `${p && !isDust ? 'add' : 'entry'}: z=${sig.z.toFixed(2)} dev=${sig.devBp.toFixed(1)}bp spread=${tk.spreadBp.toFixed(2)}bp` });
  }

  // ---- entries, strongest first, inside every cap
  candidates.sort((a, b) => b.absZ - a.absZ);
  for (const c of candidates) {
    const unit = unitUsd(c.symbol, c.tk.mid, tickers);
    if (!unit) {
      log(`  ${c.symbol} ${c.why}: skipped, no US dollar price for its base currency`);
      continue;
    }
    let usdSize = CFG.trancheFrac * equity;
    usdSize = Math.min(usdSize, CFG.maxPosFrac * equity - Math.abs(c.usd), CFG.maxGrossFrac * equity - gross);
    // Room under the net US dollar cap, in the direction this order pushes it.
    const push = c.dir * usdSign(c.symbol);
    if (push !== 0) usdSize = Math.min(usdSize, CFG.maxNetUsdFrac * equity - push * netUsd);
    if (!(usdSize >= 0.5 * CFG.trancheFrac * equity)) {
      log(`  ${c.symbol} ${c.why}: skipped, no room under the caps`);
      continue;
    }
    const qtyText = floorQty(usdSize / unit, c.inst);
    if (!(Number(qtyText) >= num(c.inst.min_qty))) continue;
    await sendOrder(ctx, c.symbol, c.dir > 0 ? 'buy' : 'sell', qtyText, c.why);
    gross += usdSize;
    netUsd += push * usdSize;
  }

  // ---- fill pacing: minimum-size orders, only when the day has seen too few fills
  await paceFills(ctx, { now, phase, dustClose, flatTight, tickers });
  saveState(state);
}

/**
 * The race asks for 10 fills; this keeps the count on its way to 16 without paying for it:
 * late in a quiet day it opens, then closes, a position of about twice the smallest order
 * (a few dollars), in the pair with the tightest spread.
 */
async function paceFills(ctx, { now, phase, dustClose, flatTight }) {
  const { state } = ctx;
  if (phase !== 'open' && phase !== 'no_entry') return;
  if (dustClose && (state.fills >= CFG.fillTarget || phase === 'no_entry')) {
    // Never leave a crumb open once the count is done or the cut is near.
    await sendOrder(ctx, dustClose.symbol, dustClose.side, dustClose.qty, 'pacing: close the crumb');
    return;
  }
  if (state.fills >= CFG.fillTarget) return;
  const lastDay = sessionDay(now) === sessionDay(RACE_END_MS - 3600_000);
  const quota = lastDay ? CFG.fillTarget - state.fills : Math.min(CFG.fillsPerDay, CFG.fillTarget - state.fills);
  const today = state.day.fills ?? 0;
  const m = minuteOfDay(now);
  const windowOpen = m >= (lastDay ? 12 * 60 : 16 * 60) && m < 20 * 60 + 30;
  if (!windowOpen || (!lastDay && today >= quota) || (lastDay && quota <= 0)) return;
  if (now - (state.lastMicroAt ?? 0) < CFG.microGapMs) return;
  if (dustClose) {
    state.lastMicroAt = now;
    await sendOrder(ctx, dustClose.symbol, dustClose.side, dustClose.qty, `pacing: close the crumb (fills ${state.fills}/${CFG.fillTarget}, today ${today})`);
    return;
  }
  flatTight.sort((a, b) => a.spreadBp - b.spreadBp);
  const pick = flatTight[0];
  if (!pick) return;
  const inst = ctx.instruments.get(pick.symbol);
  const whole = num(inst.qty_increment) >= 1;
  const qtyText = whole ? String(Math.ceil(num(inst.min_qty) * 2)) : (Math.ceil(num(inst.min_qty) * 2 * 100) / 100).toFixed(2);
  state.lastMicroAt = now;
  await sendOrder(ctx, pick.symbol, 'buy', qtyText, `pacing: smallest order (fills ${state.fills}/${CFG.fillTarget}, today ${today})`);
}

// ---------------------------------------------------------------- main

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) {
    console.error('Missing required environment variable: CT_API_KEY');
    process.exit(1);
  }
  let commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    if (!DRY) {
      console.error('RACE_COMMIT8 must be the first 8 hex characters of your submitted commit SHA');
      process.exit(1);
    }
    commit8 = '00000000';
    log('DRY_RUN without RACE_COMMIT8: previews use the placeholder 00000000');
  }
  const onlySymbols = process.env.TRADE_SYMBOLS?.split(',').map((s) => s.trim()).filter(Boolean);
  const ctx = {
    apiKey,
    commit8,
    onlySymbols: onlySymbols?.length ? onlySymbols : null,
    state: loadState(),
    instruments: null,
    instrumentsAt: 0,
    universe: [],
    bars: new Map(),
    dryN: 0,
  };
  log(`Meridian FX bot starting: api=${BASE_URL} commit8=${commit8} loop=${LOOP_MS / 1000}s dry_run=${DRY} state=${STATE_PATH}`);
  await syncCounter(ctx);

  let stop = false;
  process.on('SIGINT', () => {
    stop = true;
    log('SIGINT: stopping after this loop (open positions are left as they are)');
  });

  for (let loops = 1; !stop; loops += 1) {
    const started = Date.now();
    try {
      await step(ctx);
    } catch (err) {
      log(`loop error (continuing): ${err?.stack ?? err}`);
    }
    if (MAX_LOOPS && loops >= MAX_LOOPS) break;
    if (Date.now() >= RACE_END_MS + 30 * 60_000) {
      log('the race is over: stopping');
      break;
    }
    await sleep(Math.max(1000, LOOP_MS - (Date.now() - started)));
  }
}

process.on('unhandledRejection', (err) => log(`unhandled rejection (continuing): ${err?.stack ?? err}`));
process.on('uncaughtException', (err) => log(`uncaught exception (continuing): ${err?.stack ?? err}`));

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}

export { marketPhase, sessionDay, signalFor, floorQty, unitUsd, usdSign, step, loadState, CFG };
