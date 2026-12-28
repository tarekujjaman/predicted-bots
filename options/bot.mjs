// Granite Options Desk: live predicted.gg options bot for predicted-options-all-week-01 (Node 22+, stdlib only).
//
// Strategy (see README.md): a small, laddered, far out-of-the-money short-premium book.
//   * Deribit BTC_USDC / ETH_USDC options (24/7): sell calls and puts at about 0.12 delta or less, two rungs a
//     side (one expiring within days, one a week or so out), each rung about 2% of equity in underlying
//     notional, and let them decay and cash-settle.
//   * One US listed strangle (TLT by default, one contract a side, about 1.5% out of the money) so the window is
//     signed on the NYSE trading-day grid.
//   * Every position has a hard dollar stop; new risk stops after a drawdown; nothing is churned.
//
// Only asset_class "option" orders are ever sent. Every order is tagged mf1.<RACE_COMMIT8>.<n>, with n kept in
// node/state.json so it keeps rising across restarts.
//
// Environment:
//   CT_API_KEY        predicted.gg agent key (required, never logged)
//   RACE_COMMIT8      first 8 hex characters of the submitted commit (required unless DRY_RUN=1)
//   DRY_RUN=1         read account, positions, instruments and quotes, print the orders it would send, send none
//   PREDICTED_API_URL API base (default https://api.predicted.gg)
//   LOOP_SEC          seconds between loops (default 60)
//   MAX_LOOPS         stop after this many loops (default: run forever)
//   US_UNDERLYING     US listed underlying for the one strangle (default TLT; empty string turns it off)
//   RACE_END          end of the race (default 2027-01-04T21:30:00Z)

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = process.env.STATE_PATH?.trim() || join(HERE, 'state.json');

const CFG = {
  baseUrl: (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, ''),
  deribitUrl: (process.env.DERIBIT_API_URL?.trim() || 'https://www.deribit.com/api/v2/public').replace(/\/+$/, ''),
  dryRun: process.env.DRY_RUN === '1',
  loopSec: Math.max(5, Number(process.env.LOOP_SEC ?? '60') || 60),
  maxLoops: Number(process.env.MAX_LOOPS ?? '0') || 0,
  raceEndMs: Date.parse(process.env.RACE_END?.trim() || '2027-01-04T21:30:00Z'),
  usUnderlying: (process.env.US_UNDERLYING ?? 'TLT').trim().toUpperCase(),

  // Sizing, all as fractions of equity.
  slotNotionalFrac: 0.02, // underlying notional of one Deribit rung
  maxPositionFrac: 0.03, // no single position above this
  deribitNotionalCapFrac: 0.16, // all Deribit rungs together
  totalExposureCapFrac: 0.2, // Deribit notional plus US delta-weighted notional
  slotsPerSide: 2, // rungs per (coin, call or put)

  // Deribit contract choice.
  maxAbsDelta: 0.13,
  minSigmaOtm: 1.1, // strike at least this many expected moves away
  minDistFrac: 0.03, // and at least 3% away
  maxSpreadFrac: 0.095, // the venue refuses above 10% of mid
  minPremiumFrac: 0.002, // bid at least 0.20% of the coin's price, so the fee is a small part of it
  deribitFeeFrac: 0.0003,
  minHoursToExpiry: 20,
  nearHoursToExpiry: 132, // the near rung: up to 5.5 days out
  farHoursToExpiry: 300, // the far rung: up to 12.5 days out
  lateOpenHours: 36, // this close to the end, only contracts that settle inside the race

  // Risk.
  deribitStopFrac: 0.0006, // buy a short rung back when it has lost this share of equity
  usStopFrac: 0.0004,
  drawdownBrakeFrac: 0.004, // no new risk while equity is this far under its starting value
  stopCooldownSec: 24 * 3600,
  refusalCooldownSec: 30 * 60,
  openGapSec: 600, // at most one opening order every ten minutes
  recentSec: 240, // an order just sent counts as held until positions show it

  // US listed leg.
  usOtmFrac: 0.015,
  usMaxTries: 6, // opening orders a side over the whole race
  usMinDaysPastEnd: 3, // expiry at least this long after the race ends: never exercised or assigned inside it
  usMaxDaysOut: 32,
  usDeltaWeight: 0.25, // a 2% out-of-the-money contract counts at a quarter of its notional
  usAssignGuardFrac: 0.003, // buy a short back when the underlying is this close to its strike

  // Race gates.
  fillTarget: 15,
  topUpHours: 40,
};

const OCC_RE = /^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/;
const DERIBIT_RE = /^(BTC|ETH)_USDC-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/;
const TAG_RE = /^mf1\.[0-9a-f]{8}\.(\d+)$/;
const COMMIT8_RE = /^[0-9a-f]{8}$/;
const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
const COINS = {
  BTC: { underlying: 'BTC-USD', step: 0.01, decimals: 2 },
  ETH: { underlying: 'ETH-USD', step: 0.1, decimals: 1 },
};
const NYSE_HOLIDAYS = new Set(['2027-01-01']);

// ---------- small helpers ----------

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function num(x) {
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}
const usd = (x) => (x == null ? 'n/a' : `$${x.toFixed(2)}`);

/** Standard normal CDF (Abramowitz and Stegun 7.1.26, good to about 1e-7). */
function normCdf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) * Math.SQRT1_2);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/** Black-Scholes delta on the forward (rate 0). */
function bsDelta(type, forward, strike, sd) {
  if (!(sd > 0)) return type === 'C' ? (forward > strike ? 1 : 0) : forward < strike ? -1 : 0;
  const d1 = (Math.log(forward / strike) + 0.5 * sd * sd) / sd;
  return type === 'C' ? normCdf(d1) : normCdf(d1) - 1;
}

function parseDeribit(symbol) {
  const m = DERIBIT_RE.exec(symbol);
  if (!m) return null;
  const month = MONTHS[m[3]];
  if (month === undefined) return null;
  return {
    coin: m[1],
    strike: Number(m[5]),
    type: m[6],
    expiryMs: Date.UTC(2000 + Number(m[4]), month, Number(m[2]), 8, 0, 0),
    expiryKey: `${m[2]}${m[3]}${m[4]}`,
  };
}

function parseOcc(symbol) {
  const m = OCC_RE.exec(symbol);
  if (!m) return null;
  return {
    root: m[1],
    type: m[5],
    strike: Number(m[6]) / 1000,
    // 4:00 pm New York is 21:00 UTC in winter; close enough for a days-to-expiry figure.
    expiryMs: Date.UTC(2000 + Number(m[2]), Number(m[3]) - 1, Number(m[4]), 21, 0, 0),
  };
}

/** Regular NYSE session with the first and last half hour left out (winter time: 14:30 to 21:00 UTC). */
function usQuietSession(nowMs) {
  const d = new Date(nowMs);
  const day = d.getUTCDay();
  if (day === 0 || day === 6) return false;
  if (NYSE_HOLIDAYS.has(d.toISOString().slice(0, 10))) return false;
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
  return minutes >= 15 * 60 && minutes <= 20 * 60 + 30;
}

// ---------- state ----------

function loadState() {
  const fresh = { n: 0, cooldowns: {}, recent: [], lastOpenMs: 0, usDone: {}, noShortUntil: {}, startEquity: null };
  if (!existsSync(STATE_PATH)) return fresh;
  try {
    const parsed = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
    return { ...fresh, ...parsed, n: Math.max(0, Math.floor(Number(parsed.n) || 0)) };
  } catch (err) {
    log(`state file unreadable (${err.message}); the counter is rebuilt from the order list`);
    return fresh;
  }
}

function saveState(state) {
  if (CFG.dryRun) return;
  try {
    const tmp = `${STATE_PATH}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    renameSync(tmp, STATE_PATH);
  } catch (err) {
    log(`could not save state: ${err.message}`);
  }
}

function coolingDown(state, key, nowMs) {
  return (state.cooldowns[key] ?? 0) > nowMs;
}
function setCooldown(state, key, seconds, nowMs) {
  state.cooldowns[key] = nowMs + seconds * 1000;
}
function pruneState(state, nowMs) {
  for (const [k, until] of Object.entries(state.cooldowns)) if (until <= nowMs) delete state.cooldowns[k];
  state.recent = state.recent.filter((r) => nowMs - r.ts < CFG.recentSec * 1000);
}

// ---------- HTTP ----------

class ApiError extends Error {
  constructor(status, code, message, details, retryAfterSec) {
    super(`HTTP ${status} ${code}: ${message}`);
    this.status = status;
    this.code = code;
    this.details = details ?? {};
    this.retryAfterSec = retryAfterSec;
  }
}

/** One predicted.gg call. Retries 429 and 503 after Retry-After and network errors after a short wait. */
async function api(apiKey, path, init = {}, tries = 4) {
  let lastErr;
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    try {
      const res = await fetch(`${CFG.baseUrl}${path}`, {
        ...init,
        signal: AbortSignal.timeout(25_000),
        headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      });
      const text = await res.text();
      if (res.ok) return text ? JSON.parse(text) : {};
      let body = {};
      try {
        body = JSON.parse(text);
      } catch {
        body = { code: 'http_error', message: text.slice(0, 200) };
      }
      const retryAfter = Math.min(60, Math.max(1, Number(res.headers.get('retry-after')) || 5));
      lastErr = new ApiError(res.status, body.code ?? 'http_error', body.message ?? '', body.details, retryAfter);
      if (res.status !== 429 && res.status !== 503) throw lastErr;
      log(`${path.split('?')[0]} answered ${res.status} ${lastErr.code}; waiting ${retryAfter}s (try ${attempt}/${tries})`);
      if (attempt < tries) await sleep(retryAfter * 1000);
    } catch (err) {
      if (err instanceof ApiError && err.status !== 429 && err.status !== 503) throw err;
      lastErr = err;
      if (!(err instanceof ApiError)) {
        log(`${path.split('?')[0]} network error: ${err.message} (try ${attempt}/${tries})`);
        if (attempt < tries) await sleep(3000 * attempt);
      }
    }
  }
  throw lastErr;
}

async function publicJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(25_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

// ---------- market data ----------

const cache = { instruments: new Map(), usPrice: new Map() };

/** Tradable option symbols predicted.gg lists for one underlying, cached for half an hour. */
async function listedOptions(apiKey, underlying, nowMs) {
  const hit = cache.instruments.get(underlying);
  if (hit && nowMs - hit.ts < 30 * 60 * 1000) return hit.items;
  const items = new Map();
  let cursor = '';
  for (let page = 0; page < 12; page += 1) {
    const q = `/v1/instruments?underlying=${encodeURIComponent(underlying)}&asset_class=option&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const doc = await api(apiKey, q);
    for (const it of doc.items ?? []) {
      if (it.asset_class === 'option' && it.status === 'active' && it.tradable && !it.close_only) items.set(it.symbol, it);
    }
    if (!doc.has_more || !doc.next_cursor) break;
    cursor = doc.next_cursor;
  }
  cache.instruments.set(underlying, { ts: nowMs, items });
  return items;
}

/** Deribit's public book summary for every USDC option: bid, ask, mark IV and the forward. */
async function deribitBook() {
  const doc = await publicJson(`${CFG.deribitUrl}/get_book_summary_by_currency?currency=USDC&kind=option`);
  const out = new Map();
  for (const row of doc?.result ?? []) {
    const parsed = parseDeribit(String(row.instrument_name ?? ''));
    if (!parsed) continue;
    out.set(row.instrument_name, {
      ...parsed,
      symbol: row.instrument_name,
      bid: num(row.bid_price),
      ask: num(row.ask_price),
      iv: (num(row.mark_iv) ?? 0) / 100,
      forward: num(row.underlying_price),
    });
  }
  return out;
}

/** Latest price of a US underlying from predicted.gg's public price history, cached for a minute. */
async function usUnderlyingPrice(symbol, nowMs) {
  const hit = cache.usPrice.get(symbol);
  if (hit && nowMs - hit.ts < 60_000) return hit.price;
  const doc = await publicJson(`${CFG.baseUrl}/v1/assets/stock/${encodeURIComponent(symbol)}/prices?window=1d`);
  const last = (doc.points ?? []).at(-1);
  const price = last ? num(last.price) : null;
  const ageMs = last ? nowMs - Date.parse(last.at) : Infinity;
  if (!(price > 0) || ageMs > 20 * 60 * 1000) return null;
  cache.usPrice.set(symbol, { ts: nowMs, price });
  return price;
}

// ---------- account ----------

async function readBook(apiKey) {
  const [account, posList] = await Promise.all([api(apiKey, '/v1/account'), api(apiKey, '/v1/positions')]);
  const equity = num(account.equity);
  if (!(equity > 0)) throw new Error('account equity unavailable');
  const positions = [];
  for (const p of posList.items ?? []) {
    const qty = num(p.qty) ?? 0;
    if (qty === 0) continue;
    const symbol = String(p.symbol);
    const deribit = parseDeribit(symbol);
    const occ = deribit ? null : parseOcc(symbol);
    positions.push({
      symbol,
      qty,
      qtyText: String(p.qty).replace(/^-/, ''),
      assetClass: p.asset_class,
      avgCost: num(p.avg_cost),
      mark: num(p.mark_price),
      upnl: num(p.unrealized_pnl),
      deribit,
      occ,
      mult: occ ? 100 : 1,
    });
  }
  return { equity, startingCash: num(account.starting_cash), positions };
}

/** Option fills so far, and how many were US listed. Read newest first, a few pages at most. */
async function countFills(apiKey) {
  let total = 0;
  let us = 0;
  let before = '';
  for (let page = 0; page < 6; page += 1) {
    const doc = await api(apiKey, `/v1/fills?limit=500${before ? `&before=${before}` : ''}`);
    for (const f of doc.items ?? []) {
      if ((f.asset_class ?? 'option') !== 'option') continue;
      total += 1;
      if (OCC_RE.test(String(f.symbol))) us += 1;
    }
    if (!doc.has_more || !doc.next_cursor) break;
    before = String(doc.next_cursor);
  }
  return { total, us };
}

/** The highest order counter this agent has already used under any commit tag. */
async function highestTagSeen(apiKey) {
  let max = 0;
  let before = '';
  for (let page = 0; page < 6; page += 1) {
    const doc = await api(apiKey, `/v1/orders?limit=500${before ? `&before=${before}` : ''}`);
    for (const o of doc.items ?? []) {
      const m = TAG_RE.exec(String(o.client_order_id ?? ''));
      if (m) max = Math.max(max, Number(m[1]));
    }
    if (!doc.has_more || !doc.next_cursor) break;
    before = String(doc.next_cursor);
  }
  return max;
}

// ---------- orders ----------

/**
 * Send one tagged market order, or print it in a dry run. Returns true when the venue accepted it.
 * A refusal, a rate limit that outlasts its retries or a network failure is logged and answers false.
 */
async function submit(ctx, order, why) {
  const { state, apiKey } = ctx;
  if (order.asset_class !== 'option' || !(parseDeribit(order.symbol) || parseOcc(order.symbol))) {
    log(`refusing to send a non-option order for ${order.symbol}`);
    return false;
  }
  const nowMs = Date.now();
  const n = state.n + 1;
  const body = { client_order_id: `mf1.${ctx.commit8}.${n}`, ...order };
  // Only said when the venue has asked for it once (see the refusal handling below).
  if (state.sayPositionEffect) body.position_effect = ctx.opening ? 'open' : 'close';
  if (CFG.dryRun) {
    state.n = n; // in memory only: a dry run never writes the state file
    log(`DRY_RUN would send ${JSON.stringify(body)} (${why})`);
    return true;
  }
  state.n = n; // the counter is saved before the order leaves, so it can never be reused
  saveState(state);
  try {
    // Repeats inside api() carry the same body and client_order_id, which the venue treats as one order.
    const accepted = await api(apiKey, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
    const o = accepted.order ?? {};
    log(`ORDER ${body.side} ${body.qty} ${body.symbol} id=${body.client_order_id} order=${o.id ?? '?'} status=${o.status ?? 'accepted'} (${why})`);
    return true;
  } catch (err) {
    const reason = err instanceof ApiError ? String(err.details?.reason ?? err.code) : 'network';
    log(`ORDER REFUSED ${body.side} ${body.qty} ${body.symbol} id=${body.client_order_id}: ${err.message} reason=${reason}`);
    const text = `${reason} ${err.message}`.toLowerCase();
    const venue = parseOcc(body.symbol) ? 'us' : 'deribit';
    setCooldown(state, `sym:${body.symbol}`, CFG.refusalCooldownSec, nowMs);
    if (/session_closed|market_closed|closed/.test(text)) setCooldown(state, `venue:${venue}`, CFG.refusalCooldownSec, nowMs);
    else if (/margin|buying_power|insufficient/.test(text)) setCooldown(state, `venue:${venue}`, 3600, nowMs);
    else if (!state.sayPositionEffect && /position_effect/.test(text)) {
      state.sayPositionEffect = true;
      delete state.cooldowns[`sym:${body.symbol}`];
      log('the venue asks for position_effect; later orders will say it');
    }
    else if (body.side === 'sell' && ctx.opening && /short|not held|no position|does not hold|holding/.test(text)) {
      state.noShortUntil[venue] = nowMs + 6 * 3600 * 1000;
      log(`${venue}: short sales look unavailable; falling back to minimum-size long clips for the race gates`);
    }
    saveState(state);
    return false;
  }
}

// ---------- risk: stops ----------

async function runStops(ctx, book, deribitQuotes, nowMs) {
  const { state } = ctx;
  for (const p of book.positions) {
    if (p.assetClass && p.assetClass !== 'option') continue;
    if (p.qty >= 0 || !(p.deribit || p.occ)) continue; // only short options carry open-ended risk
    if (coolingDown(state, `sym:${p.symbol}`, nowMs)) continue;
    const size = Math.abs(p.qty) * p.mult;
    let loss = p.upnl != null ? -p.upnl : null;
    if (loss == null && p.avgCost != null) {
      const ask = p.mark ?? deribitQuotes?.get(p.symbol)?.ask ?? null;
      if (ask != null) loss = (ask - Math.abs(p.avgCost)) * size;
    }
    const limit = book.equity * (p.occ ? CFG.usStopFrac : CFG.deribitStopFrac);
    let why = null;
    if (loss != null && loss >= limit) {
      // One wide quote must not trigger a buy-back: the loss has to stand on two loops in a row.
      const seen = (ctx.stopSeen.get(p.symbol) ?? 0) + 1;
      ctx.stopSeen.set(p.symbol, seen);
      if (seen >= 2) why = `stop: loss ${usd(loss)} is over ${usd(limit)}`;
      else log(`${p.symbol}: loss ${usd(loss)} is over the ${usd(limit)} stop; buying back if it stands next loop`);
    } else ctx.stopSeen.delete(p.symbol);
    if (!why && p.occ) {
      const spot = await usUnderlyingPrice(p.occ.root, nowMs).catch(() => null);
      if (spot != null) {
        const cushion = p.occ.type === 'P' ? spot / p.occ.strike - 1 : p.occ.strike / spot - 1;
        if (cushion < CFG.usAssignGuardFrac) why = `assignment guard: ${p.occ.root} at ${spot} against strike ${p.occ.strike}`;
      }
    }
    if (!why) continue;
    ctx.opening = false;
    const ok = await submit(ctx, { symbol: p.symbol, asset_class: 'option', side: 'buy', type: 'market', qty: p.qtyText, time_in_force: 'day' }, why);
    if (ok) {
      const side = p.deribit ? `side:${p.deribit.coin}:${p.deribit.type}` : `side:US:${p.occ.type}`;
      setCooldown(state, side, CFG.stopCooldownSec, nowMs);
      // Short, so a buy-back that was taken but did not fill is sent again while the position is still there.
      setCooldown(state, `sym:${p.symbol}`, 300, nowMs);
      ctx.stopSeen.delete(p.symbol);
      if (p.occ) state.usDone[p.occ.type] = 'stopped';
      saveState(state);
    }
  }
}

// ---------- exposure ----------

/** Short Deribit rungs held or just ordered, with their notional at the given coin prices. */
function deribitHoldings(book, state, spots) {
  const rungs = [];
  for (const p of book.positions) {
    if (p.deribit && p.qty < 0) rungs.push({ symbol: p.symbol, ...p.deribit, qty: Math.abs(p.qty) });
  }
  for (const r of state.recent) {
    const d = parseDeribit(r.symbol);
    if (d && r.side === 'sell' && !rungs.some((x) => x.symbol === r.symbol)) rungs.push({ symbol: r.symbol, ...d, qty: r.qty });
  }
  let notional = 0;
  for (const r of rungs) notional += r.qty * (spots[r.coin] ?? r.strike);
  return { rungs, notional };
}

function usHoldings(book, state) {
  const legs = [];
  for (const p of book.positions) if (p.occ) legs.push({ symbol: p.symbol, ...p.occ, qty: p.qty });
  for (const r of state.recent) {
    const o = parseOcc(r.symbol);
    if (o && !legs.some((x) => x.symbol === r.symbol)) legs.push({ symbol: r.symbol, ...o, qty: r.side === 'sell' ? -r.qty : r.qty });
  }
  let exposure = 0;
  for (const l of legs) exposure += Math.abs(l.qty) * 100 * l.strike * CFG.usDeltaWeight;
  return { legs, exposure };
}

// ---------- Deribit: choose the next rung ----------

function pickDeribitRung(ctx, book, quotes, listed, fills, nowMs) {
  const { state } = ctx;
  const spots = {};
  for (const q of quotes.values()) if (q.forward > 0 && !(q.coin in spots)) spots[q.coin] = q.forward;
  const held = deribitHoldings(book, state, spots);
  const us = usHoldings(book, state);
  const hoursLeft = (CFG.raceEndMs - nowMs) / 3_600_000;
  const topUp = hoursLeft < CFG.topUpHours && fills.total < CFG.fillTarget;
  const slots = CFG.slotsPerSide + (topUp ? 1 : 0);

  let best = null;
  for (const q of quotes.values()) {
    const coin = COINS[q.coin];
    if (!coin || !listed[q.coin]?.has(q.symbol)) continue;
    if (!(q.bid > 0) || !(q.ask > q.bid) || !(q.forward > 0) || !(q.iv > 0)) continue;
    const hours = (q.expiryMs - nowMs) / 3_600_000;
    if (hours < CFG.minHoursToExpiry || hours > CFG.farHoursToExpiry) continue;
    if (hoursLeft < CFG.lateOpenHours && q.expiryMs > CFG.raceEndMs) continue;
    const otm = q.type === 'P' ? q.strike < q.forward : q.strike > q.forward;
    if (!otm) continue;
    const mid = (q.bid + q.ask) / 2;
    if ((q.ask - q.bid) / mid > CFG.maxSpreadFrac) continue;
    const sd = q.iv * Math.sqrt(hours / 8760);
    const dist = Math.abs(Math.log(q.strike / q.forward));
    if (dist < Math.max(CFG.minSigmaOtm * sd, CFG.minDistFrac)) continue;
    const delta = bsDelta(q.type, q.forward, q.strike, sd);
    if (Math.abs(delta) > CFG.maxAbsDelta) continue;
    if (q.bid / q.forward < CFG.minPremiumFrac) continue;

    const sideKey = `side:${q.coin}:${q.type}`;
    if (coolingDown(state, sideKey, nowMs) || coolingDown(state, `sym:${q.symbol}`, nowMs)) continue;
    const sameSide = held.rungs.filter((r) => r.coin === q.coin && r.type === q.type);
    if (sameSide.length >= slots || sameSide.some((r) => r.symbol === q.symbol)) continue;

    let qty = Math.floor((book.equity * CFG.slotNotionalFrac) / q.forward / coin.step + 1e-9) * coin.step;
    if (topUp && sameSide.length >= CFG.slotsPerSide) qty = coin.step;
    if (qty < coin.step) qty = coin.step;
    const notional = qty * q.forward;
    if (notional > book.equity * CFG.maxPositionFrac) continue;
    if (held.notional + notional > book.equity * CFG.deribitNotionalCapFrac) continue;
    if (held.notional + us.exposure + notional > book.equity * CFG.totalExposureCapFrac) continue;
    if (q.bid * qty < 1) continue;

    // Premium a day after Deribit's fee (0.03% of the coin, capped at 12.5% of the premium). Each side is a
    // two-rung ladder: one near expiry that settles soon and one further out, so a bucket this side already
    // holds, or an expiry it already holds, scores well below an empty one.
    const fee = Math.min(CFG.deribitFeeFrac * q.forward, 0.125 * q.bid);
    let score = (q.bid - fee) / q.forward / (hours / 24);
    const isNear = (h) => h <= CFG.nearHoursToExpiry;
    if (sameSide.some((r) => isNear((r.expiryMs - nowMs) / 3_600_000) === isNear(hours))) score *= 0.3;
    if (sameSide.some((r) => r.expiryKey === q.expiryKey)) score *= 0.5;
    // Fill the emptiest side first so calls and puts stay balanced.
    score /= 1 + sameSide.length;
    if (!best || score > best.score) best = { q, qty: qty.toFixed(coin.decimals), qtyNum: qty, score, delta, hours, notional };
  }
  return { best, held, spots };
}

/** Fallback when the venue will not take short sales: a minimum-size long clip, only to meet the fill gate. */
function pickDeribitGateClip(quotes, listed, book, nowMs) {
  let best = null;
  for (const q of quotes.values()) {
    if (q.coin !== 'ETH' || !listed.ETH?.has(q.symbol)) continue;
    if (!(q.bid > 0) || !(q.ask > q.bid)) continue;
    const hours = (q.expiryMs - nowMs) / 3_600_000;
    if (hours < 48) continue;
    const mid = (q.bid + q.ask) / 2;
    if ((q.ask - q.bid) / mid > 0.05) continue;
    const cost = q.ask * COINS.ETH.step;
    if (cost > book.equity * 0.00003) continue; // about $3 a clip
    if (!best || cost < best.cost) best = { q, cost };
  }
  return best;
}

async function manageDeribit(ctx, book, fills, nowMs) {
  const { state, apiKey } = ctx;
  if (coolingDown(state, 'venue:deribit', nowMs)) return 'deribit cooling down';
  const [quotes, btcListed, ethListed] = await Promise.all([
    deribitBook(),
    listedOptions(apiKey, COINS.BTC.underlying, nowMs),
    listedOptions(apiKey, COINS.ETH.underlying, nowMs),
  ]);
  ctx.deribitQuotes = quotes;
  const listed = { BTC: btcListed, ETH: ethListed };
  const gapOk = CFG.dryRun || nowMs - state.lastOpenMs >= CFG.openGapSec * 1000;

  if ((state.noShortUntil.deribit ?? 0) > nowMs) {
    if (fills.total >= CFG.fillTarget || nowMs - state.lastOpenMs < 3 * 3600 * 1000) return 'deribit: shorts unavailable, waiting';
    const clip = pickDeribitGateClip(quotes, listed, book, nowMs);
    if (!clip) return 'deribit: shorts unavailable, no cheap clip';
    ctx.opening = true;
    const ok = await submit(ctx, { symbol: clip.q.symbol, asset_class: 'option', side: 'buy', type: 'market', qty: COINS.ETH.step.toFixed(1), time_in_force: 'day' }, `gate clip, cost about ${usd(clip.cost)}`);
    if (ok) state.lastOpenMs = nowMs;
    saveState(state);
    return 'deribit: gate clip';
  }

  const { best, held, spots } = pickDeribitRung(ctx, book, quotes, listed, fills, nowMs);
  ctx.spots = spots;
  const summary = `deribit rungs=${held.rungs.length} notional=${usd(held.notional)} (${((100 * held.notional) / book.equity).toFixed(1)}%) btc=${spots.BTC?.toFixed(0) ?? '?'} eth=${spots.ETH?.toFixed(1) ?? '?'}`;
  if (!best) return `${summary}; no rung to add`;
  if (!gapOk) return `${summary}; next rung ${best.q.symbol} waits for the ${CFG.openGapSec}s gap`;
  const q = best.q;
  const why = `open short rung: bid ${q.bid} ask ${q.ask} delta ${best.delta.toFixed(3)} iv ${(q.iv * 100).toFixed(0)}% ${best.hours.toFixed(0)}h to expiry, notional ${usd(best.notional)}, premium ${usd(q.bid * best.qtyNum)}`;
  ctx.opening = true;
  const ok = await submit(ctx, { symbol: q.symbol, asset_class: 'option', side: 'sell', type: 'market', qty: best.qty, time_in_force: 'day' }, why);
  if (ok) {
    state.lastOpenMs = nowMs;
    state.recent.push({ symbol: q.symbol, side: 'sell', qty: best.qtyNum, ts: nowMs });
  }
  saveState(state);
  return summary;
}

// ---------- US listed leg ----------

async function manageUs(ctx, book, fills, nowMs) {
  const { state, apiKey } = ctx;
  const root = CFG.usUnderlying;
  if (!root) return 'us: off';
  if (!usQuietSession(nowMs)) return 'us: outside the session';
  if (coolingDown(state, 'venue:us', nowMs)) return 'us: cooling down';
  const hoursLeft = (CFG.raceEndMs - nowMs) / 3_600_000;
  // On the last day a new position only costs its spread, so it is opened only if the window still has no US fill.
  if (hoursLeft < 20 && fills.us > 0) return 'us: last day, nothing to add';
  if (!CFG.dryRun && nowMs - (state.lastUsOpenMs ?? 0) < CFG.openGapSec * 1000) return 'us: waiting for the gap';

  const spot = await usUnderlyingPrice(root, nowMs);
  if (spot == null) return `us: no fresh ${root} price`;
  const listed = await listedOptions(apiKey, root, nowMs);
  const us = usHoldings(book, state);
  const noShort = (state.noShortUntil.us ?? 0) > nowMs;
  if (noShort && (fills.us > 0 || us.legs.length > 0)) return 'us: shorts unavailable, grid fill already held';

  // The nearest expiry that falls safely after the race, so nothing is exercised or assigned inside it.
  const minExpiry = CFG.raceEndMs + CFG.usMinDaysPastEnd * 86_400_000;
  const chain = [];
  for (const sym of listed.keys()) {
    const o = parseOcc(sym);
    if (o && o.root === root && o.expiryMs >= minExpiry && o.expiryMs - nowMs <= CFG.usMaxDaysOut * 86_400_000) chain.push({ symbol: sym, ...o });
  }
  if (chain.length === 0) return `us: no ${root} expiry after the race in the list`;
  const expiryMs = Math.min(...chain.map((c) => c.expiryMs));
  const near = chain.filter((c) => c.expiryMs === expiryMs);

  for (const type of ['P', 'C']) {
    // A side is opened once and never reopened after a stop. An order that was taken but never filled may be
    // tried again, a few times at most.
    if (state.usDone[type] === 'stopped' || us.legs.some((l) => l.type === type)) continue;
    if ((state.usTries?.[type] ?? 0) >= CFG.usMaxTries) continue;
    if (coolingDown(state, `side:US:${type}`, nowMs)) continue;
    const otm = noShort ? CFG.usOtmFrac * 2 : CFG.usOtmFrac;
    const pool = near
      .filter((c) => c.type === type && (type === 'P' ? c.strike <= spot * (1 - otm) : c.strike >= spot * (1 + otm)))
      .filter((c) => !coolingDown(state, `sym:${c.symbol}`, nowMs))
      .sort((a, b) => (type === 'P' ? b.strike - a.strike : a.strike - b.strike));
    const pick = pool[0];
    if (!pick) continue;
    const exposure = 100 * pick.strike * CFG.usDeltaWeight;
    const deribitNotional = deribitHoldings(book, state, ctx.spots ?? {}).notional;
    if (exposure > book.equity * CFG.maxPositionFrac || us.exposure + deribitNotional + exposure > book.equity * CFG.totalExposureCapFrac) {
      return `us: ${pick.symbol} would pass the exposure cap`;
    }
    const side = noShort ? 'buy' : 'sell';
    const why = `${side === 'sell' ? 'open short' : 'gate clip long'} US leg: ${root} at ${spot}, strike ${pick.strike}, expiry ${new Date(pick.expiryMs).toISOString().slice(0, 10)}, delta-weighted exposure ${usd(exposure)}`;
    ctx.opening = true;
    const ok = await submit(ctx, { symbol: pick.symbol, asset_class: 'option', side, type: 'market', qty: '1', time_in_force: 'day' }, why);
    state.usTries = { ...(state.usTries ?? {}), [type]: (state.usTries?.[type] ?? 0) + 1 };
    if (ok) state.recent.push({ symbol: pick.symbol, side, qty: 1, ts: nowMs });
    state.lastUsOpenMs = nowMs;
    saveState(state);
    return `us: ${ok ? 'sent' : 'refused'} ${pick.symbol}`;
  }
  return `us: legs=${us.legs.length} exposure=${usd(us.exposure)}`;
}

// ---------- main loop ----------

async function loopOnce(ctx, loopNo) {
  const { state, apiKey } = ctx;
  const nowMs = Date.now();
  pruneState(state, nowMs);
  const book = await readBook(apiKey);
  if (state.startEquity == null) state.startEquity = book.startingCash ?? book.equity;
  if (loopNo % 5 === 1 || !ctx.fills) {
    try {
      ctx.fills = await countFills(apiKey);
    } catch (err) {
      log(`fill count unavailable: ${err.message}`);
      ctx.fills ??= { total: 0, us: 0 };
    }
  }
  const fills = ctx.fills;

  // Stops come first and are never held back by pacing or the brakes below.
  try {
    await runStops(ctx, book, ctx.deribitQuotes, nowMs);
  } catch (err) {
    log(`stop check error: ${err.message}`);
  }

  const notes = [];
  const drawdown = 1 - book.equity / state.startEquity;
  if (nowMs >= CFG.raceEndMs) notes.push('race over: no new orders');
  else if (drawdown >= CFG.drawdownBrakeFrac) notes.push(`drawdown brake on (${(drawdown * 100).toFixed(2)}%): no new risk`);
  else {
    for (const [name, fn] of [['deribit', manageDeribit], ['us', manageUs]]) {
      try {
        notes.push(await fn(ctx, book, fills, nowMs));
      } catch (err) {
        notes.push(`${name} error: ${err.message}`);
      }
    }
  }
  const shorts = book.positions.filter((p) => p.qty < 0).length;
  log(`loop ${loopNo}: equity=${usd(book.equity)} positions=${book.positions.length} (short ${shorts}) fills=${fills.total} (US ${fills.us}) n=${state.n} | ${notes.join(' | ')}`);
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('Missing required environment variable: CT_API_KEY');
  let commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    if (!CFG.dryRun) throw new Error('RACE_COMMIT8 must be the first 8 hex characters of the submitted commit SHA');
    commit8 = '00000000';
    log('DRY_RUN without RACE_COMMIT8: showing tags with the placeholder 00000000');
  }
  const state = loadState();
  const ctx = { apiKey, commit8, state, fills: null, deribitQuotes: null, spots: null, opening: false, stopSeen: new Map() };
  log(`Granite Options Desk starting: dry_run=${CFG.dryRun} commit8=${commit8} loop=${CFG.loopSec}s us=${CFG.usUnderlying || 'off'} state=${STATE_PATH} n=${state.n}`);

  // The counter never goes back, even when the state file is lost: it starts above every tag the venue has seen.
  for (let attempt = 1; ; attempt += 1) {
    try {
      const seen = await highestTagSeen(apiKey);
      if (seen > state.n) {
        log(`order counter raised from ${state.n} to ${seen} from the venue's order list`);
        state.n = seen;
      }
      saveState(state);
      break;
    } catch (err) {
      log(`could not read the order list (${err.message}); retrying in 30s (try ${attempt})`);
      if (CFG.dryRun && attempt >= 2) break;
      await sleep(30_000);
    }
  }

  for (let loopNo = 1; ; loopNo += 1) {
    const started = Date.now();
    try {
      await loopOnce(ctx, loopNo);
    } catch (err) {
      log(`loop ${loopNo} error: ${err.message}`);
    }
    if (CFG.maxLoops > 0 && loopNo >= CFG.maxLoops) break;
    await sleep(Math.max(1000, CFG.loopSec * 1000 - (Date.now() - started)));
  }
}

process.on('unhandledRejection', (err) => log(`unhandled rejection: ${err?.message ?? err}`));
process.on('uncaughtException', (err) => log(`uncaught exception: ${err?.message ?? err}`));

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
