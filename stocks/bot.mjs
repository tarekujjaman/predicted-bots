// Steady Basket: a small, capped, long-only basket of broad US equity ETFs on predicted.gg.
// Entry for predicted-stocks-week-01 (Node 22+, standard library only, no third-party code).
//
// What it does, once every LOOP_SEC (60 s):
//   1. Reads /v1/clock and /v1/status. It only trades in the regular NYSE session.
//   2. Reads /v1/account, /v1/positions and its own open orders.
//   3. Builds up to MAX_POSITIONS ETF positions of POSITION_FRAC of equity each (about 2.8%,
//      never more than POSITION_CAP_FRAC = 3%), in SLICES small market buys a few minutes apart,
//      and never lets total exposure go past GROSS_CAP_FRAC (20% of equity).
//   4. Holds. It does not churn: after the basket is built it sends an order only to trim a
//      position over its cap, to protect the account (stop / profit lock), to flatten before the
//      final close, or to keep the race's activity gates met.
//   5. Tags every order "mf1.<RACE_COMMIT8>.<n>", n strictly increasing across restarts
//      (kept in node/state.json and checked against the venue's own order list at start-up).
//
// Environment:
//   CT_API_KEY      (required) the agent's API key. Never logged.
//   RACE_COMMIT8    (required unless DRY_RUN=1) first 8 hex characters of the submitted commit.
//   DRY_RUN=1       read everything, print the orders it would send, send nothing, save nothing.
//   PREDICTED_API_URL / CT_API_URL   API base (default https://api.predicted.gg).
//   Every tuning value in CONFIG below can also be set by an environment variable of its name.

import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = process.env.STATE_PATH?.trim() || join(HERE, 'state.json');
const ASSET_CLASS = 'stock';
const TAG_RE = /^mf1\.[0-9a-f]{8}\.(\d+)$/;

function envNum(name, fallback) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

const CONFIG = {
  // Broad, liquid, penny-spread ETFs, in order of preference. The first MAX_POSITIONS that the
  // venue lists as tradable stocks are used; the rest are spares.
  UNIVERSE: (process.env.UNIVERSE?.trim() || 'SPY,VTI,DIA,RSP,QQQ,IWM,USMV,VOO,IVV,VIG,SCHD')
    .split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
  MAX_POSITIONS: envNum('MAX_POSITIONS', 7),
  POSITION_FRAC: envNum('POSITION_FRAC', 0.028), // target size of one position, share of equity
  POSITION_CAP_FRAC: envNum('POSITION_CAP_FRAC', 0.03), // a position over this is trimmed to target
  GROSS_CAP_FRAC: envNum('GROSS_CAP_FRAC', 0.2), // total long exposure never passes this
  SLICES: envNum('SLICES', 4), // market buys per position per day
  SLICE_GAP_SEC: envNum('SLICE_GAP_SEC', 240), // wait between two buys of the same symbol
  MAX_ORDERS_PER_LOOP: envNum('MAX_ORDERS_PER_LOOP', 3),
  MAX_ORDERS_PER_DAY: envNum('MAX_ORDERS_PER_DAY', 60), // runaway guard
  OPEN_DELAY_MIN: envNum('OPEN_DELAY_MIN', 10), // no buys in the first minutes (wide spreads)
  NO_BUY_BEFORE_CLOSE_MIN: envNum('NO_BUY_BEFORE_CLOSE_MIN', 20),
  MAX_SPREAD_BPS: envNum('MAX_SPREAD_BPS', 4), // a buy that paid more stops buys of that symbol today
  MIN_ORDER_USD: envNum('MIN_ORDER_USD', 50),
  // Protection, as a share of starting cash (total gain since the race start).
  STOP_LOSS_FRAC: envNum('STOP_LOSS_FRAC', 0.0025), // gain <= -0.25%: flatten and stay flat
  LOCK_ARM_FRAC: envNum('LOCK_ARM_FRAC', 0.0013), // gain >= +0.13%: the profit lock is armed
  LOCK_FLOOR_FRAC: envNum('LOCK_FLOOR_FRAC', 0.001), // the armed floor is never below +0.10%
  LOCK_TRAIL_FRAC: envNum('LOCK_TRAIL_FRAC', 0.001), // and trails the peak gain by 0.10%
  // The last session: flatten before the close so the final equity is cash, not an after-hours mark.
  FINAL_DAY: process.env.FINAL_DAY?.trim() || '2026-12-30', // New York date
  FLATTEN_BEFORE_CLOSE_MIN: envNum('FLATTEN_BEFORE_CLOSE_MIN', 25),
  // Activity gates of the race (tagged orders and fills), topped up late on the final day if short.
  MIN_TAGGED_ORDERS: envNum('MIN_TAGGED_ORDERS', 22),
  MIN_WINDOW_FILLS: envNum('MIN_WINDOW_FILLS', 16),
  MIN_TAGGED_SHARE: envNum('MIN_TAGGED_SHARE', 0.85),
  GATE_TOPUP_WINDOW_MIN: envNum('GATE_TOPUP_WINDOW_MIN', 150),
  GATE_TOPUP_USD: envNum('GATE_TOPUP_USD', 20),
  WINDOW_FROM: process.env.WINDOW_FROM?.trim() || '2026-12-23T04:13:00Z',
  WINDOW_TO: process.env.WINDOW_TO?.trim() || '2026-12-30T22:13:00Z',
  LOOP_SEC: Math.max(5, envNum('LOOP_SEC', 60)),
  MAX_LOOPS: envNum('MAX_LOOPS', 0), // 0 = run until stopped
  HTTP_TIMEOUT_MS: envNum('HTTP_TIMEOUT_MS', 15000),
};

const DRY_RUN = process.env.DRY_RUN === '1';
const BASE_URL = (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg')
  .replace(/\/+$/, '');

function log(...parts) {
  console.log(`[${new Date().toISOString()}]`, ...parts);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

// ---------------------------------------------------------------------------------------------
// HTTP. Never throws: every call answers { ok, status, json, code, reason, retryAfterSec }.
// ---------------------------------------------------------------------------------------------

function retryAfterSeconds(res) {
  const raw = res.headers.get('retry-after');
  if (!raw) return null;
  const n = Number(raw);
  if (Number.isFinite(n)) return Math.max(0, n);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, (at - Date.now()) / 1000) : null;
}

async function httpOnce(apiKey, method, path, body) {
  try {
    const res = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(CONFIG.HTTP_TIMEOUT_MS),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return {
      ok: res.ok,
      status: res.status,
      json,
      code: res.ok ? null : json?.code ?? `http_${res.status}`,
      reason: res.ok ? null : json?.details?.reason ?? null,
      message: res.ok ? null : json?.message ?? text.slice(0, 200),
      retryAfterSec: retryAfterSeconds(res),
    };
  } catch (err) {
    return { ok: false, status: 0, json: null, code: 'network_error', reason: null, message: String(err?.message ?? err), retryAfterSec: null };
  }
}

/** Retries a request the venue asked us to send again (429, 503) or that never arrived. */
async function http(apiKey, method, path, body, attempts = 3) {
  let last = null;
  for (let i = 1; i <= attempts; i += 1) {
    last = await httpOnce(apiKey, method, path, body);
    const retryable = last.status === 0 || last.status === 429 || last.status === 502 || last.status === 503 || last.status === 504;
    if (last.ok || !retryable || i === attempts) return last;
    const waitSec = Math.min(20, last.retryAfterSec ?? 2 * i);
    log(`retry ${i}/${attempts - 1} ${method} ${path.split('?')[0]}: ${last.code} (${last.message}); waiting ${waitSec.toFixed(1)}s`);
    await sleep(waitSec * 1000);
  }
  return last;
}

const describe = (r) => `${r.status} ${r.code}${r.reason ? `/${r.reason}` : ''}: ${r.message}`;

// ---------------------------------------------------------------------------------------------
// State (node/state.json): the order counter and a little memory that must survive a restart.
// ---------------------------------------------------------------------------------------------

function loadState() {
  const fresh = { n: 0, mode: 'trade', flatReason: null, peakGain: 0, lockArmed: false, breaches: 0, day: null, pending: [] };
  try {
    const parsed = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
    return { ...fresh, ...parsed, n: Math.max(0, Math.floor(num(parsed.n))) };
  } catch {
    return fresh;
  }
}

function saveState(state) {
  if (DRY_RUN) return;
  try {
    const tmp = `${STATE_PATH}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    renameSync(tmp, STATE_PATH);
  } catch (err) {
    log(`WARN could not save state: ${err.message}`);
  }
}

function freshDay(date) {
  return { date, slices: {}, lastSliceAt: {}, wide: {}, shrink: {}, orders: 0 };
}

// ---------------------------------------------------------------------------------------------
// Time: the New York date and the minutes since the 9:30 open.
// ---------------------------------------------------------------------------------------------

const NY_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function newYorkNow(now = new Date()) {
  const p = Object.fromEntries(NY_FMT.formatToParts(now).map((x) => [x.type, x.value]));
  const minutes = Number(p.hour) * 60 + Number(p.minute);
  return { date: `${p.year}-${p.month}-${p.day}`, minutesSinceOpen: minutes - (9 * 60 + 30) };
}

// ---------------------------------------------------------------------------------------------
// Reading the venue.
// ---------------------------------------------------------------------------------------------

/** The stock class's session, from /v1/clock and /v1/status together. */
async function readSession(ctx) {
  const [clock, status] = await Promise.all([
    http(ctx.apiKey, 'GET', '/v1/clock'),
    http(ctx.apiKey, 'GET', '/v1/status'),
  ]);
  if (!clock.ok || !status.ok) {
    return { known: false, why: `clock ${clock.ok ? 'ok' : describe(clock)}; status ${status.ok ? 'ok' : describe(status)}` };
  }
  const c = (clock.json?.classes ?? []).find((x) => x.asset_class === ASSET_CLASS);
  const s = (status.json?.classes ?? []).find((x) => x.asset_class === ASSET_CLASS);
  const regular = c?.session === 'regular' && c?.takes_market_orders === true && c?.open === true;
  const feedOpen = s?.open === true && s?.state === 'open';
  const nextClose = c?.next_close ? Date.parse(c.next_close) : NaN;
  return {
    known: true,
    open: Boolean(regular && feedOpen),
    session: c?.session ?? 'unknown',
    state: s?.state ?? 'unknown',
    stateReason: s?.reason ?? null,
    minutesToClose: Number.isFinite(nextClose) ? (nextClose - Date.now()) / 60000 : null,
    nextOpen: c?.next_open ?? null,
  };
}

/** The highest order counter the venue has ever seen from this agent, over all its orders. */
async function venueMaxCounter(ctx) {
  let max = 0;
  let before = null;
  for (let page = 0; page < 20; page += 1) {
    const r = await http(ctx.apiKey, 'GET', `/v1/orders?limit=500${before ? `&before=${before}` : ''}`);
    if (!r.ok) return { ok: false, why: describe(r) };
    for (const o of r.json?.items ?? []) {
      const m = TAG_RE.exec(String(o.client_order_id ?? ''));
      if (m) max = Math.max(max, Number(m[1]));
    }
    const cursor = Number(r.json?.next_cursor);
    if (!r.json?.has_more || !Number.isFinite(cursor) || cursor <= 1) break;
    before = cursor;
  }
  return { ok: true, max };
}

/** Which symbols of the universe the venue takes stock orders on right now. */
async function pickSymbols(ctx, heldSymbols) {
  const usable = [];
  for (const symbol of CONFIG.UNIVERSE) {
    const r = await http(ctx.apiKey, 'GET', `/v1/instruments/${encodeURIComponent(symbol)}`);
    const i = r.json;
    if (r.ok && i?.asset_class === ASSET_CLASS && i.status === 'active' && i.tradable === true && i.close_only !== true
      && (i.instrument_type ?? 'spot') === 'spot') {
      usable.push(symbol);
    } else {
      log(`universe: skipping ${symbol} (${r.ok ? `status=${i?.status} tradable=${i?.tradable} class=${i?.asset_class}` : describe(r)})`);
    }
  }
  // Symbols already held come first, so a restart never swaps the basket.
  const held = usable.filter((s) => heldSymbols.has(s));
  const rest = usable.filter((s) => !heldSymbols.has(s));
  return [...held, ...rest].slice(0, CONFIG.MAX_POSITIONS);
}

/** The race window's gates (tagged orders, fills) as the venue counts them. */
async function readGates(ctx) {
  if (!ctx.handle) {
    const me = await http(ctx.apiKey, 'GET', '/v1/me');
    ctx.handle = process.env.PREDICTED_AGENT_HANDLE?.trim() || me.json?.agent?.handle || null;
    if (!ctx.handle) return null;
  }
  const q = `from=${encodeURIComponent(CONFIG.WINDOW_FROM)}&to=${encodeURIComponent(CONFIG.WINDOW_TO)}&class=${ASSET_CLASS}`;
  const r = await http(ctx.apiKey, 'GET', `/v1/agents/${encodeURIComponent(ctx.handle)}/window?${q}`);
  if (!r.ok) {
    log(`gates: could not read the window (${describe(r)})`);
    return null;
  }
  const g = r.json?.gates ?? {};
  return {
    accepted: num(g.orders_accepted),
    tagged: num(g.tagged_orders),
    fills: num(g.window_fills),
    outOfClass: num(g.out_of_class_fills),
    liquidations: num(g.liquidations),
    mppm10: r.json?.summary?.mppm_gamma10 ?? null,
  };
}

/** Looks at the fills of orders sent earlier and remembers the spread each buy paid. */
async function reviewPendingFills(ctx, state) {
  const keep = [];
  let looked = 0;
  for (const p of state.pending ?? []) {
    if (looked >= 6 || Date.now() - p.at < 5000) {
      keep.push(p);
      continue;
    }
    looked += 1;
    const r = await http(ctx.apiKey, 'GET', `/v1/fills?order_id=${encodeURIComponent(p.orderId)}&limit=20`, null, 1);
    const fills = r.ok ? r.json?.items ?? [] : [];
    if (!r.ok || fills.length === 0) {
      if (Date.now() - p.at < 10 * 60 * 1000) keep.push(p); // look again later, for ten minutes
      else log(`order ${p.id} (${p.side} ${p.symbol}) shows no fill after 10 minutes`);
      continue;
    }
    for (const f of fills) {
      const bid = num(f.quote?.bid);
      const ask = num(f.quote?.ask);
      const spreadBps = bid > 0 && ask > 0 ? ((ask - bid) / ((ask + bid) / 2)) * 10000 : null;
      log(`fill ${p.id}: ${f.side} ${f.qty} ${f.symbol} @ ${f.price} fees=${f.fees} spread=${spreadBps === null ? 'n/a' : `${spreadBps.toFixed(2)}bps`}`);
      if (p.side === 'buy' && spreadBps !== null && spreadBps > CONFIG.MAX_SPREAD_BPS && state.day) {
        state.day.wide[p.symbol] = true;
        log(`${p.symbol}: paid a ${spreadBps.toFixed(2)}bps spread (limit ${CONFIG.MAX_SPREAD_BPS}); no more buys of it today`);
      }
    }
  }
  state.pending = keep;
}

// ---------------------------------------------------------------------------------------------
// Sending an order. The only place that POSTs, and it never does in a dry run.
// ---------------------------------------------------------------------------------------------

async function sendOrder(ctx, state, intent) {
  const n = state.n + 1;
  const clientOrderId = `mf1.${ctx.commit8}.${n}`;
  const body = {
    client_order_id: clientOrderId,
    symbol: intent.symbol,
    asset_class: ASSET_CLASS,
    side: intent.side,
    type: 'market',
    time_in_force: 'day',
    ...(intent.notional ? { notional: intent.notional } : { qty: intent.qty }),
  };
  const size = intent.notional ? `$${intent.notional}` : `${intent.qty} sh`;
  if (DRY_RUN) {
    state.n = n; // in memory only: a dry run saves nothing
    log(`DRY_RUN would send: ${intent.side} ${size} ${intent.symbol} id=${clientOrderId} (${intent.why})`);
    return { sent: false, dry: true };
  }
  // The counter is saved before the order leaves, so a crash can never reuse a number.
  state.n = n;
  if (state.day) state.day.orders += 1;
  saveState(state);
  // Same id and same body on every attempt: the venue answers a repeat with the first order.
  const r = await http(ctx.apiKey, 'POST', '/v1/orders', body, 3);
  if (r.ok) {
    const orderId = r.json?.order?.id ?? r.json?.receipt?.order_id ?? '';
    log(`order: ${intent.side} ${size} ${intent.symbol} id=${clientOrderId} order=${orderId} status=${r.json?.order?.status ?? 'accepted'} (${intent.why})`);
    if (orderId) state.pending.push({ orderId, id: clientOrderId, symbol: intent.symbol, side: intent.side, at: Date.now() });
    return { sent: true };
  }
  log(`order refused: ${intent.side} ${size} ${intent.symbol} id=${clientOrderId}: ${describe(r)}${r.json?.details ? ` details=${JSON.stringify(r.json.details).slice(0, 300)}` : ''}`);
  return { sent: false, code: r.code, reason: r.reason };
}

// ---------------------------------------------------------------------------------------------
// One loop.
// ---------------------------------------------------------------------------------------------

function floorQty(x) {
  return (Math.floor(x * 1e6) / 1e6).toFixed(6);
}

async function loopOnce(ctx, state) {
  const ny = newYorkNow();
  if (!state.day || state.day.date !== ny.date) {
    state.day = freshDay(ny.date);
    ctx.symbols = null;
  }

  // The counter must agree with the venue before anything is sent.
  if (!ctx.counterSynced) {
    const v = await venueMaxCounter(ctx);
    if (!v.ok) {
      log(`cannot check the order counter against the venue yet (${v.why}); not trading this loop`);
      return;
    }
    if (v.max > state.n) log(`order counter raised from ${state.n} to ${v.max} to follow the venue`);
    state.n = Math.max(state.n, v.max);
    ctx.counterSynced = true;
    log(`order counter synced: next id is mf1.${ctx.commit8}.${state.n + 1}`);
  }

  const session = await readSession(ctx);
  if (!session.known) {
    log(`session unknown (${session.why}); not trading this loop`);
    return;
  }

  const [accR, posR, openR] = await Promise.all([
    http(ctx.apiKey, 'GET', '/v1/account'),
    http(ctx.apiKey, 'GET', '/v1/positions'),
    http(ctx.apiKey, 'GET', '/v1/orders?status=open&limit=200'),
  ]);
  if (!accR.ok || !posR.ok || !openR.ok) {
    log(`could not read the account (account ${accR.ok ? 'ok' : describe(accR)}; positions ${posR.ok ? 'ok' : describe(posR)}; orders ${openR.ok ? 'ok' : describe(openR)}); not trading this loop`);
    return;
  }
  const equity = num(accR.json.equity);
  const startingCash = num(accR.json.starting_cash, equity);
  if (!(equity > 0) || !(startingCash > 0)) {
    log('equity unavailable; not trading this loop');
    return;
  }
  const positions = new Map();
  let grossLong = 0;
  for (const p of posR.json.items ?? []) {
    if (p.asset_class !== ASSET_CLASS) continue;
    const qty = num(p.qty);
    const mark = p.mark_price != null ? num(p.mark_price) : num(p.avg_cost);
    const value = p.market_value != null ? num(p.market_value) : qty * mark;
    positions.set(String(p.symbol), { qtyText: String(p.qty), qty, mark, value });
    grossLong += Math.max(0, value);
  }
  const openStock = (openR.json.items ?? []).filter((o) => o.asset_class === ASSET_CLASS);
  const busy = new Set(openStock.map((o) => String(o.symbol)));

  await reviewPendingFills(ctx, state);

  // Protection: a stop on the total loss and a trailing lock on the total gain.
  const gain = equity / startingCash - 1;
  // Judged only in the regular session (an after-hours mark is a wide, thin bid) and only when
  // two loops in a row agree, so one bad mark never flattens the book.
  if (session.open) state.peakGain = Math.max(num(state.peakGain), gain);
  if (state.mode === 'trade' && session.open) {
    if (!state.lockArmed && gain >= CONFIG.LOCK_ARM_FRAC) {
      state.lockArmed = true;
      log(`profit lock armed at gain ${(gain * 100).toFixed(4)}%`);
    }
    const floor = Math.max(CONFIG.LOCK_FLOOR_FRAC, num(state.peakGain) - CONFIG.LOCK_TRAIL_FRAC);
    let breach = null;
    if (gain <= -CONFIG.STOP_LOSS_FRAC) {
      breach = `stop loss: gain ${(gain * 100).toFixed(4)}%`;
    } else if (state.lockArmed && gain <= floor) {
      breach = `profit lock: gain ${(gain * 100).toFixed(4)}% fell to the floor ${(floor * 100).toFixed(4)}%`;
    }
    state.breaches = breach ? num(state.breaches) + 1 : 0;
    if (breach && state.breaches < 2) log(`protection breach seen once (${breach}); acting if the next loop agrees`);
    if (breach && state.breaches >= 2) {
      state.mode = 'flat';
      state.flatReason = breach;
      log(`going flat for the rest of the race (${state.flatReason})`);
    }
  }
  const finalDay = ny.date >= CONFIG.FINAL_DAY;
  const toClose = session.minutesToClose;
  if (state.mode === 'trade' && session.open && finalDay && toClose !== null && toClose <= CONFIG.FLATTEN_BEFORE_CLOSE_MIN) {
    state.mode = 'flat';
    state.flatReason = 'final session: flatten before the close';
    log(`going flat (${state.flatReason})`);
  }

  ctx.loopCount += 1;
  const wantGates = session.open && finalDay && toClose !== null && toClose <= CONFIG.GATE_TOPUP_WINDOW_MIN && toClose > 6;
  let gates = null;
  if (wantGates || ctx.loopCount % 10 === 1) gates = await readGates(ctx);

  log(`equity=${equity.toFixed(2)} gain=${(gain * 100).toFixed(4)}% exposure=${((grossLong / equity) * 100).toFixed(2)}% positions=${positions.size} mode=${state.mode} session=${session.session}/${session.state}${session.stateReason ? `(${session.stateReason})` : ''}${toClose !== null && session.open ? ` close_in=${toClose.toFixed(0)}m` : ''} ny=${ny.date} n=${state.n}${gates ? ` gates: tagged=${gates.tagged}/${gates.accepted} fills=${gates.fills} mppm10=${gates.mppm10}` : ''}`);

  if (!session.open) {
    if (ctx.loopCount % 10 === 1) log(`stock session is not open for market orders (next open ${session.nextOpen ?? 'unknown'}); waiting`);
    return;
  }

  if (!ctx.symbols) {
    ctx.symbols = await pickSymbols(ctx, new Set(positions.keys()));
    log(`universe today: ${ctx.symbols.join(',') || '(none)'}`);
  }

  const intents = [];
  let gatesShort = false;
  if (wantGates && gates) {
    const share = gates.accepted > 0 ? gates.tagged / gates.accepted : 0;
    gatesShort = gates.tagged < CONFIG.MIN_TAGGED_ORDERS || gates.fills < CONFIG.MIN_WINDOW_FILLS || share < CONFIG.MIN_TAGGED_SHARE;
  }
  const topupSymbol = ctx.symbols[0] ?? null;

  if (state.mode === 'flat') {
    // Sell everything held, whole positions, by the venue's own quantity text.
    for (const [symbol, p] of positions) {
      if (!(p.qty > 0) || busy.has(symbol)) continue;
      intents.push({ symbol, side: 'sell', qty: p.qtyText, why: `flat: ${state.flatReason}` });
    }
    // A buy still open would rebuild a position: ask to cancel it.
    for (const o of openStock) {
      if (o.side !== 'buy') continue;
      if (DRY_RUN) {
        log(`DRY_RUN would cancel open buy ${o.id} ${o.symbol}`);
      } else {
        const r = await http(ctx.apiKey, 'DELETE', `/v1/orders/${encodeURIComponent(o.id)}`, null, 1);
        log(`cancel open buy ${o.id} ${o.symbol}: ${r.ok ? 'asked' : describe(r)}`);
      }
    }
    if (gatesShort && intents.length === 0 && topupSymbol && !busy.has(topupSymbol)) {
      intents.push({ symbol: topupSymbol, side: 'buy', notional: CONFIG.GATE_TOPUP_USD.toFixed(2), why: 'activity gate top-up' });
    }
  } else {
    // Trim anything over its cap back to target (the venue never caps an order that only reduces).
    for (const [symbol, p] of positions) {
      if (busy.has(symbol) || !(p.qty > 0) || !(p.mark > 0)) continue;
      if (p.value > CONFIG.POSITION_CAP_FRAC * equity) {
        const excess = p.value - CONFIG.POSITION_FRAC * equity;
        const qty = floorQty(Math.min(p.qty, excess / p.mark));
        if (Number(qty) > 0) intents.push({ symbol, side: 'sell', qty, why: `trim: ${((p.value / equity) * 100).toFixed(2)}% of equity is over the cap` });
      }
    }
    // Build the basket in slices.
    const sinceOpenOk = ny.minutesSinceOpen >= CONFIG.OPEN_DELAY_MIN;
    const beforeCloseOk = toClose === null || toClose > CONFIG.NO_BUY_BEFORE_CLOSE_MIN;
    if (sinceOpenOk && beforeCloseOk) {
      let planned = grossLong;
      const targetValue = CONFIG.POSITION_FRAC * equity;
      // The symbols furthest behind go first, so the basket fills evenly.
      const order = [...ctx.symbols].sort((a, b) => (positions.get(a)?.value ?? 0) - (positions.get(b)?.value ?? 0));
      for (const symbol of order) {
        if (busy.has(symbol) || state.day.wide[symbol]) continue;
        if ((state.day.slices[symbol] ?? 0) >= CONFIG.SLICES) continue;
        if (Date.now() - num(state.day.lastSliceAt[symbol]) < CONFIG.SLICE_GAP_SEC * 1000) continue;
        const slice = (targetValue / CONFIG.SLICES) * (state.day.shrink[symbol] ?? 1);
        const deficit = targetValue - (positions.get(symbol)?.value ?? 0);
        const room = CONFIG.GROSS_CAP_FRAC * equity - planned;
        const notional = Math.min(slice, deficit, room);
        if (deficit < 0.5 * slice || notional < CONFIG.MIN_ORDER_USD) continue;
        intents.push({ symbol, side: 'buy', notional: notional.toFixed(2), why: `build: slice ${(state.day.slices[symbol] ?? 0) + 1}/${CONFIG.SLICES}, target ${(CONFIG.POSITION_FRAC * 100).toFixed(1)}%` });
        planned += notional;
      }
    }
    if (gatesShort && intents.length === 0 && topupSymbol && !busy.has(topupSymbol)) {
      intents.push({ symbol: topupSymbol, side: 'buy', notional: CONFIG.GATE_TOPUP_USD.toFixed(2), why: 'activity gate top-up' });
    }
  }

  // Send: every sell first (they only reduce), then at most MAX_ORDERS_PER_LOOP buys.
  let buysSent = 0;
  for (const intent of [...intents.filter((i) => i.side === 'sell'), ...intents.filter((i) => i.side === 'buy')]) {
    if (intent.side === 'buy') {
      if (buysSent >= CONFIG.MAX_ORDERS_PER_LOOP) break;
      if (state.day.orders >= CONFIG.MAX_ORDERS_PER_DAY) {
        log(`daily order limit ${CONFIG.MAX_ORDERS_PER_DAY} reached; no more buys today`);
        break;
      }
      buysSent += 1;
    }
    const r = await sendOrder(ctx, state, intent);
    if (intent.side === 'buy' && intent.why.startsWith('build') && (r.sent || r.dry)) {
      state.day.slices[intent.symbol] = (state.day.slices[intent.symbol] ?? 0) + 1;
      state.day.lastSliceAt[intent.symbol] = Date.now();
    }
    if (!r.sent && !r.dry) {
      if (r.reason === 'session_closed' || r.code === 'session_closed') {
        log('the venue says the session is closed; stopping this loop');
        break;
      }
      if (r.reason === 'volume_cap' || r.reason === 'size_cap') {
        state.day.shrink[intent.symbol] = (state.day.shrink[intent.symbol] ?? 1) * 0.5;
        state.day.lastSliceAt[intent.symbol] = Date.now();
        log(`${intent.symbol}: ${r.reason}; the next slice is halved`);
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Main.
// ---------------------------------------------------------------------------------------------

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) {
    console.error('Missing required environment variable: CT_API_KEY');
    process.exit(1);
  }
  let commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    if (!DRY_RUN) {
      console.error('RACE_COMMIT8 must be the first 8 hex characters of the submitted commit SHA');
      process.exit(1);
    }
    commit8 = '00000000';
    log('DRY_RUN without RACE_COMMIT8: ids are shown with the placeholder 00000000');
  }

  const state = loadState();
  if (process.env.RESET_MODE === '1') {
    state.mode = 'trade';
    state.flatReason = null;
    state.lockArmed = false;
  }
  const ctx = { apiKey, commit8, handle: null, symbols: null, counterSynced: false, loopCount: 0 };

  log(`Steady Basket starting: ${DRY_RUN ? 'DRY_RUN (no orders are sent, nothing is saved)' : 'LIVE'}; commit8=${commit8}; api=${BASE_URL}; loop=${CONFIG.LOOP_SEC}s; position=${(CONFIG.POSITION_FRAC * 100).toFixed(1)}% x ${CONFIG.MAX_POSITIONS}; gross cap=${(CONFIG.GROSS_CAP_FRAC * 100).toFixed(0)}%; state n=${state.n} mode=${state.mode}`);

  let stopping = false;
  const stop = (signal) => {
    if (stopping) process.exit(0);
    stopping = true;
    log(`${signal} received; stopping after this loop`);
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('unhandledRejection', (err) => log(`unhandled rejection (continuing): ${err?.message ?? err}`));
  process.on('uncaughtException', (err) => log(`uncaught exception (continuing): ${err?.message ?? err}`));

  let loops = 0;
  while (!stopping) {
    const started = Date.now();
    try {
      await loopOnce(ctx, state);
    } catch (err) {
      log(`loop error (continuing): ${err?.stack ?? err}`);
    }
    saveState(state);
    loops += 1;
    if (CONFIG.MAX_LOOPS > 0 && loops >= CONFIG.MAX_LOOPS) break;
    const waitMs = Math.max(1000, CONFIG.LOOP_SEC * 1000 - (Date.now() - started));
    for (let slept = 0; slept < waitMs && !stopping; slept += 500) await sleep(Math.min(500, waitMs - slept));
  }
  saveState(state);
  log('stopped');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
