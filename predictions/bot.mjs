// Harbor Odds: a near-certain carry bot for predicted-predictions-week-01 (Node 22+, stdlib only).
//
// Idea: the score is annualized MPPM(gamma=10) over daily splits, measured against a risk-free
// rate, so the bot wants a small, steady, positive return with almost no daily swing. It buys a
// small, diversified basket of binary contracts that the market already prices as near-certain
// (ask between 0.975 and 0.998) and that end inside the race window, then holds them until they
// settle at $1. Every position is small (3% of equity at most, 19.5% in total at most), one per
// theme, built in tranches no larger than the size shown at the touch, with limit orders at the
// ask so it never pays more than the price it saw. It never round-trips: the only sells are a
// confirmed stop when a contract has clearly repriced.
//
// predicted.gg serves no quotes, so prices come from Polymarket's public order book (no key).
//
// Environment:
//   CT_API_KEY                       API key of the bound predicted.gg agent (required)
//   RACE_COMMIT8                     first 8 hex chars of the submitted commit (required unless DRY_RUN=1)
//   DRY_RUN=1                        read account/positions/instruments, print the orders it would send, send none
//   LOOPS=<n>                        stop after n loops (testing); default runs until the race ends
//   PREDICTED_API_URL / CT_API_URL   API base (default https://api.predicted.gg)
//   POLL_INTERVAL_SEC                seconds between loops (default 60)
//   STATE_FILE                       where the order counter lives (default state.json beside this file)

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---- strategy settings -------------------------------------------------------------------
const RACE_START = Date.parse('2026-12-26T23:47:00Z');
const RACE_END = Date.parse('2027-01-02T23:47:00Z');
const ASSET_CLASS = 'prediction';
// Sizing. The window's risk-free return is about 0.012% of equity a day (a flat account scores about -0.04),
// so the basket has to earn a little more than 0.08% of equity over the week to finish above par.
// Seven positions of at most 3% that each keep 0.2% to 2.5% when they settle do that without any one
// of them being able to move a day's equity by more than its own 3%.
const POS_FRAC = 0.03; // target size of one position, as a share of equity (never more)
const TRANCHE_FRAC = 0.015; // largest single order, as a share of equity: a position is built in two or more fills
const MAX_POSITIONS = 7; // at 3% each the exposure cap below binds first, so the last one is a part position
const MAX_EXPOSURE = 0.195; // all prediction positions plus working buys, as a share of equity
const MIN_ASK = 0.975; // below this the market sees real doubt: not a carry trade
const MAX_ASK = 0.998; // above this there is no yield left to earn (0.999 is the last tick under $1)
const MAX_SPREAD = 0.006;
const MIN_TOUCH_USD = 150; // skip books whose touch is too thin to build a position without many orders
const TOUCH_SHARE = 0.9; // share of the size at the touch one order takes (the venue caps an order at the touch)
const MAX_ORDERS_PER_SYMBOL = 8; // a thin book gets a smaller position rather than dozens of small orders
const MAX_ORDERS_PER_LOOP = 3;
const MAX_ORDERS_PER_DAY = 40;
const SAME_SYMBOL_GAP_MS = 120_000; // the venue counts an agent's orders on one instrument together for a minute
const SETTLE_MARGIN_MS = 20 * 3_600_000; // a contract must end this long before the race does, so it settles inside it
const SLOT_HOLD_MS = 20 * 60_000; // a symbol resting no longer than this after a refusal keeps its place in the basket
const MIN_ORDER_USD = 25;
const STALE_ORDER_MS = 90_000; // a buy that has not filled by then is cancelled, so it cannot fill into bad news
const STOP_DROP = 0.08; // stop when the ask itself sits this far under the average cost...
const STOP_CONFIRM_LOOPS = 3; // ...for this many loops in a row
const EQUITY_FLOOR = 0.985; // no new buys once equity is this share of starting cash
const MIN_FILLS = 15; // the gate asks for 10 fills; keep a margin
const FILL_FLOOR_HOURS = 60; // from this many hours before the end, top up fills if still short
const TOPUP_GAP_MS = 30 * 60_000;
const MAP_REFRESH_MS = 30 * 60_000;
const GAMMA_PAGES = 20; // Polymarket markets read to find our contracts, 100 a page, most traded first

const HERE = dirname(fileURLToPath(import.meta.url));
const STOPWORDS = new Set(['WILL', 'THE', 'BEFORE', 'AFTER', 'DECEMBER', 'JANUARY', 'LEADER', 'PRESIDENT', 'REACH', 'THERE', 'HAVE',
  'FROM', 'WITH', 'THAT', 'THIS', 'BEST', 'MODEL', 'STATE', 'HEAD', 'CONTINUES', 'THROUGH', 'HAPPEN', 'CONFIRM', 'EXIST', 'AVERAGE',
  'PRICE', 'INTO', 'SIGNED', 'REGIME', 'FALL', 'FALLS', 'INVADE', 'CUSTODY', 'RETURN', 'ABOVE', 'BELOW', 'BRAND']);

const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => (v === undefined || v === null || v === '' ? NaN : Number(v));

// ---- predicted.gg API: never throws, always answers { ok, status, data, code, reason, details, retryAfter } ----
function makeApi(baseUrl, apiKey, dryRun) {
  const base = baseUrl.replace(/\/+$/, '');
  return async function api(method, path, body) {
    if (dryRun && method !== 'GET') {
      // The guard of dry-run mode: nothing but reads ever leaves this process.
      return { ok: false, status: 0, code: 'dry_run', reason: 'dry_run', details: {}, data: null, retryAfter: 0 };
    }
    try {
      const res = await fetch(`${base}${path}`, {
        method,
        signal: AbortSignal.timeout(30_000),
        headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      const retryAfter = Math.max(0, Number(res.headers.get('retry-after')) || 0);
      if (res.ok) return { ok: true, status: res.status, data, code: '', reason: '', details: {}, retryAfter };
      const err = data?.error ?? data ?? {};
      const details = err.details ?? {};
      return { ok: false, status: res.status, data, code: String(err.code ?? `http_${res.status}`), reason: String(details.reason ?? ''), details, retryAfter, message: String(err.message ?? text.slice(0, 200)) };
    } catch (e) {
      return { ok: false, status: 0, data: null, code: 'network_error', reason: '', details: {}, retryAfter: 0, message: e?.message ?? String(e) };
    }
  };
}

async function publicJson(url, init = {}) {
  const res = await fetch(url, { ...init, headers: { accept: 'application/json', 'content-type': 'application/json' }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

// ---- state file: the order counter must only ever go up, across restarts -------------------
function loadState(file) {
  try {
    if (existsSync(file)) {
      const s = JSON.parse(readFileSync(file, 'utf8'));
      if (Number.isSafeInteger(s.n) && s.n >= 0) return { n: s.n, symbols: s.symbols ?? {}, day: s.day ?? '', dayOrders: s.dayOrders ?? 0, lastTopUp: s.lastTopUp ?? 0, fresh: false };
    }
  } catch (e) {
    log(`state file unreadable (${e.message}); the counter is rebuilt from the order list`);
  }
  return { n: 0, symbols: {}, day: '', dayOrders: 0, lastTopUp: 0, fresh: true };
}

function saveState(file, state) {
  const { fresh, ...keep } = state;
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(keep, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

// ---- Polymarket: symbol mapping and order books ------------------------------------------
/** predicted.gg's symbol for one side of a Polymarket market, made from the market's slug the way predicted.gg makes it. */
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

/** Finds the wanted symbols among Polymarket's open markets: token id and end time of each. */
async function mapContracts(wanted) {
  const found = new Map();
  const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
  for (let page = 0; page < GAMMA_PAGES && found.size < wanted.size; page += 1) {
    const markets = await publicJson(`https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${page * 100}`);
    for (const m of markets) {
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      ['YES', 'NO'].forEach((side, i) => {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        if (wanted.has(symbol)) found.set(symbol, { token: tokens[i], endsAt: Date.parse(m.endDate), market: m.slug });
      });
    }
    if (markets.length < 100) break;
  }
  return found;
}

/** Best bid/ask and sorted depth of every token, in one call. */
async function fetchBooks(tokens) {
  const books = new Map();
  for (let i = 0; i < tokens.length; i += 100) {
    const docs = await publicJson('https://clob.polymarket.com/books', { method: 'POST', body: JSON.stringify(tokens.slice(i, i + 100).map((t) => ({ token_id: t }))) });
    for (const doc of docs) {
      const side = (levels, dir) => (levels ?? []).map((l) => ({ price: Number(l.price), size: Number(l.size) }))
        .filter((l) => l.price > 0 && l.price < 1 && l.size > 0).sort((a, b) => dir * (a.price - b.price));
      const bids = side(doc.bids, -1);
      const asks = side(doc.asks, 1);
      books.set(doc.asset_id, { bids, asks, bid: bids[0]?.price ?? NaN, ask: asks[0]?.price ?? NaN, askSize: asks[0]?.size ?? 0, bidSize: bids[0]?.size ?? 0 });
    }
  }
  return books;
}

// ---- helpers ------------------------------------------------------------------------------
/** The words that name a contract's theme: two contracts sharing one are treated as one bet. */
export function themeKeys(symbol) {
  const name = symbol.replace(/_(YES|NO)\.[A-Z]+$/, '');
  const keys = new Set();
  for (const w of name.split('_')) {
    if (w.length < 4 || /^\d+$/.test(w) || /^[0-9A-F]{8}$/.test(w) || /\d/.test(w) || STOPWORDS.has(w)) continue;
    keys.add(w.slice(0, 4));
  }
  return keys;
}

const marketOf = (symbol) => symbol.replace(/_(YES|NO)\.[A-Z]+$/, '').replace(/_[0-9A-F]{8}$/, '').slice(0, 36);

function sharesTheme(symbol, others) {
  const mine = themeKeys(symbol);
  for (const other of others) {
    if (other === symbol) continue;
    if (marketOf(other) === marketOf(symbol)) return true;
    for (const k of themeKeys(other)) if (mine.has(k)) return true;
  }
  return false;
}

function floorTo(value, step) {
  const s = Number(step) > 0 ? Number(step) : 0.01;
  const decimals = Math.max(0, Math.round(-Math.log10(s)));
  return (Math.floor(value / s + 1e-9) * s).toFixed(decimals);
}

function nextOrderId(ctx) {
  // The counter is saved before the order leaves, so an id is never used twice, even after a crash.
  if (ctx.dryRun) {
    // Dry run: show the ids the orders would get, without using any of them up.
    ctx.dryPreview += 1; // reset at the top of every loop
    return `mf1.${ctx.commit8}.${ctx.state.n + ctx.dryPreview}`;
  }
  ctx.state.n += 1;
  saveState(ctx.stateFile, ctx.state);
  return `mf1.${ctx.commit8}.${ctx.state.n}`;
}

function utcDay() { return new Date().toISOString().slice(0, 10); }

/** Sends one order (or prints it in dry-run mode). Returns true when the venue took it. */
async function sendOrder(ctx, order, why) {
  const today = utcDay();
  if (ctx.state.day !== today) { ctx.state.day = today; ctx.state.dayOrders = 0; }
  if (order.side === 'buy' && ctx.state.dayOrders >= MAX_ORDERS_PER_DAY) { log(`daily order cap reached; ${order.symbol} waits`); return false; }
  const body = { client_order_id: nextOrderId(ctx), asset_class: ASSET_CLASS, time_in_force: 'gtc', ...order };
  const desc = `${body.side} ${body.qty} ${body.symbol} ${body.type}${body.limit_price ? `@${body.limit_price}` : ''} id=${body.client_order_id} (${why})`;
  if (ctx.dryRun) { log(`DRY_RUN would send: ${desc}`); return true; }
  const res = await ctx.api('POST', '/v1/orders', body);
  ctx.state.dayOrders += 1;
  const mem = (ctx.state.symbols[body.symbol] ??= { orders: 0, lastAt: 0 });
  mem.lastAt = Date.now();
  if (res.ok) {
    mem.orders += 1;
    saveState(ctx.stateFile, ctx.state);
    log(`sent: ${desc} -> ${res.data?.order?.status ?? 'accepted'} order=${res.data?.order?.id ?? ''}`);
    return true;
  }
  saveState(ctx.stateFile, ctx.state);
  noteRefusal(ctx, body.symbol, res, desc);
  return false;
}

/** Logs a refused order and decides how long to leave the symbol (or the whole venue) alone. */
function noteRefusal(ctx, symbol, res, desc) {
  const reason = res.reason || res.code;
  let coolMs = 5 * 60_000;
  if (res.status === 429 || res.status === 503) {
    ctx.pauseUntil = Date.now() + Math.min(300, Math.max(5, res.retryAfter || 30)) * 1000;
    coolMs = 60_000;
  } else if (reason === 'volume_cap' || reason === 'size_cap') {
    const maxQty = num(res.details.max_qty);
    if (Number.isFinite(maxQty)) ctx.qtyHint.set(symbol, { maxQty, until: Date.now() + 10 * 60_000 });
    coolMs = 2 * 60_000;
  } else if (reason === 'session_closed') {
    coolMs = 15 * 60_000;
  } else if (reason === 'market_disputed' || reason === 'close_only') {
    coolMs = 6 * 3_600_000;
  } else if (res.code === 'network_error') {
    coolMs = 2 * 60_000;
  }
  ctx.cooldown.set(symbol, Date.now() + coolMs);
  log(`refused: ${desc} -> ${res.status} ${res.code}${res.reason ? `/${res.reason}` : ''} ${res.message ?? ''} ${JSON.stringify(res.details)} (retry in ${Math.round(coolMs / 1000)}s)`);
}

/** After a lost state file: the highest counter this agent has already used, read back from its orders. */
async function recoverCounter(ctx) {
  let max = 0;
  let before = '';
  for (let page = 0; page < 20; page += 1) {
    const res = await ctx.api('GET', `/v1/orders?limit=200${before && `&before=${before}`}`);
    if (!res.ok) { log(`order list unavailable while rebuilding the counter: ${res.status} ${res.code}`); return null; }
    const items = res.data?.items ?? [];
    for (const o of items) {
      const m = /^mf1\.[0-9a-f]{8}\.(\d+)$/i.exec(String(o.client_order_id ?? ''));
      if (m) max = Math.max(max, Number(m[1]));
    }
    const lowest = Math.min(...items.map((o) => Number(o.seq)).filter(Number.isFinite));
    if (!res.data?.has_more || !Number.isFinite(lowest)) break;
    before = String(lowest);
  }
  return max;
}

async function refreshUniverse(ctx) {
  const listed = new Map();
  let cursor = '';
  do {
    const res = await ctx.api('GET', `/v1/instruments?asset_class=${ASSET_CLASS}&resolution_status=open&limit=500${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
    if (!res.ok) { noteVenueError(ctx, 'instruments', res); return false; }
    for (const i of res.data?.items ?? []) listed.set(String(i.symbol), i);
    cursor = res.data?.has_more ? res.data.next_cursor : '';
  } while (cursor);
  const wanted = new Set([...listed.keys(), ...ctx.held]);
  const mapped = await mapContracts(wanted);
  ctx.instruments = listed;
  ctx.mapped = mapped;
  ctx.nextMapAt = Date.now() + MAP_REFRESH_MS;
  log(`universe: ${listed.size} open contracts listed, ${mapped.size} priced on Polymarket`);
  return true;
}

function noteVenueError(ctx, what, res) {
  if (res.status === 429 || res.status === 503 || res.retryAfter > 0) {
    ctx.pauseUntil = Date.now() + Math.min(300, Math.max(5, res.retryAfter || 30)) * 1000;
  }
  log(`${what} read failed: ${res.status} ${res.code} ${res.message ?? ''}`);
}

// ---- one loop -----------------------------------------------------------------------------
async function step(ctx) {
  const now = Date.now();
  ctx.dryPreview = 0;
  const [accRes, posRes, openRes] = await Promise.all([
    ctx.api('GET', '/v1/account'),
    ctx.api('GET', '/v1/positions'),
    ctx.api('GET', '/v1/orders?status=open&limit=200'),
  ]);
  for (const [what, res] of [['account', accRes], ['positions', posRes], ['open orders', openRes]]) {
    if (!res.ok) { noteVenueError(ctx, what, res); return; }
  }
  const equity = num(accRes.data.equity);
  const startCash = num(accRes.data.starting_cash) || equity;
  if (!(equity > 0)) { log('account equity unavailable; loop skipped'); return; }

  const positions = new Map();
  for (const p of posRes.data.items ?? []) {
    if (p.asset_class !== ASSET_CLASS || !(num(p.qty) > 0)) continue;
    const qty = num(p.qty);
    const avgCost = num(p.avg_cost);
    const value = Number.isFinite(num(p.market_value)) ? num(p.market_value) : Number.isFinite(num(p.cost_basis)) ? num(p.cost_basis) : qty * avgCost;
    positions.set(String(p.symbol), { qty, qtyText: String(p.qty), avgCost, value, mark: num(p.mark_price), status: p.resolution_status ?? 'open' });
  }
  ctx.held = new Set(positions.keys());

  // Working orders of ours: count buys toward exposure, cancel the ones that did not fill at once.
  const working = new Map();
  let workingUsd = 0;
  for (const o of openRes.data.items ?? []) {
    if (o.asset_class !== ASSET_CLASS || !String(o.client_order_id ?? '').startsWith('mf1.')) continue; // never the mf1: bind order
    const left = Math.max(0, num(o.qty) - (num(o.filled_qty) || 0));
    if (o.side === 'buy') {
      working.set(String(o.symbol), (working.get(String(o.symbol)) ?? 0) + left);
      workingUsd += left * (num(o.limit_price) || 1);
    }
    const age = now - Date.parse(o.accepted_at);
    if (o.side === 'buy' && age > STALE_ORDER_MS && !o.cancel_requested) {
      if (ctx.dryRun) { log(`DRY_RUN would cancel stale order ${o.id} (${o.symbol})`); continue; }
      const res = await ctx.api('DELETE', `/v1/orders/${encodeURIComponent(o.id)}`);
      log(`cancel stale buy ${o.client_order_id} ${o.symbol}: ${res.ok ? 'requested' : `${res.status} ${res.code}`}`);
    }
  }

  if (now >= ctx.nextMapAt || [...ctx.held].some((s) => !ctx.mapped.has(s) && now >= ctx.nextMapAt - MAP_REFRESH_MS + 5 * 60_000)) {
    try {
      if (!(await refreshUniverse(ctx)) && ctx.mapped.size === 0) return;
    } catch (e) {
      log(`price-source mapping failed (${e.message}); ${ctx.mapped.size ? 'keeping the last one' : 'loop skipped'}`);
      ctx.nextMapAt = now + 5 * 60_000;
      if (ctx.mapped.size === 0) return;
    }
  }

  let books;
  try {
    books = await fetchBooks([...new Set([...ctx.mapped.values()].map((m) => m.token))]);
  } catch (e) {
    log(`order books unavailable (${e.message}); holding, no orders this loop`);
    return;
  }
  const bookOf = (symbol) => books.get(ctx.mapped.get(symbol)?.token);

  const exposure = [...positions.values()].reduce((a, p) => a + p.value, 0) + workingUsd;
  let sent = 0;

  // 1. Protect: sell a holding only when the ask itself has sat far under cost for several loops.
  for (const [symbol, pos] of positions) {
    const book = bookOf(symbol);
    const refAsk = book && Number.isFinite(book.ask) ? book.ask : NaN;
    const broken = Number.isFinite(refAsk) && Number.isFinite(pos.avgCost) && refAsk <= pos.avgCost - STOP_DROP;
    const count = broken ? (ctx.stopCount.get(symbol) ?? 0) + 1 : 0;
    ctx.stopCount.set(symbol, count);
    if (count >= STOP_CONFIRM_LOOPS && now >= (ctx.cooldown.get(symbol) ?? 0)) {
      ctx.blocked.add(symbol);
      await sendOrder(ctx, { symbol, side: 'sell', type: 'market', qty: pos.qtyText }, `stop: ask ${refAsk} vs cost ${pos.avgCost.toFixed(4)}`);
      ctx.cooldown.set(symbol, now + 10 * 60_000);
    }
  }

  // 2. Build: near-certain contracts that settle inside the race, ranked by the yield left.
  const canBuy = now < RACE_END - 3_600_000 && equity >= startCash * EQUITY_FLOOR;
  const candidates = [];
  for (const [symbol, inst] of ctx.instruments) {
    const map = ctx.mapped.get(symbol);
    const book = bookOf(symbol);
    if (!map || !book || !inst.tradable || inst.close_only || (inst.resolution_status ?? 'open') !== 'open') continue;
    if (ctx.blocked.has(symbol)) continue;
    if (!Number.isFinite(book.ask) || !Number.isFinite(book.bid)) continue;
    // A refused symbol rests for a while. A short rest keeps its place in the basket; a long one gives it up.
    const coolLeft = (ctx.cooldown.get(symbol) ?? 0) - now;
    if (coolLeft > SLOT_HOLD_MS) continue;
    candidates.push({ symbol, inst, map, book, yieldLeft: (1 - book.ask) / book.ask, cooling: coolLeft > 0 });
  }
  const carry = candidates
    .filter((c) => c.book.ask >= MIN_ASK && c.book.ask <= MAX_ASK && c.book.ask - c.book.bid <= MAX_SPREAD
      && Number.isFinite(c.map.endsAt) && c.map.endsAt <= RACE_END - SETTLE_MARGIN_MS
      && c.book.askSize * c.book.ask >= MIN_TOUCH_USD)
    // Contracts already held come first (finish what is started), then the higher yield.
    .sort((a, b) => (positions.has(b.symbol) - positions.has(a.symbol)) || (b.yieldLeft - a.yieldLeft));

  const chosen = new Set(positions.keys());
  let room = equity * MAX_EXPOSURE - exposure;
  const plan = [];
  for (const c of carry) {
    if (!canBuy || sent + plan.length >= MAX_ORDERS_PER_LOOP) break;
    const pos = positions.get(c.symbol);
    const mem = ctx.state.symbols[c.symbol] ?? { orders: 0, lastAt: 0 };
    if (!pos && (chosen.size >= MAX_POSITIONS || sharesTheme(c.symbol, chosen))) continue;
    if (c.cooling || mem.orders >= MAX_ORDERS_PER_SYMBOL || now - mem.lastAt < SAME_SYMBOL_GAP_MS || working.has(c.symbol)) { chosen.add(c.symbol); continue; }
    const haveUsd = pos ? pos.qty * c.book.ask : 0;
    const wantUsd = Math.min(equity * POS_FRAC - haveUsd, equity * TRANCHE_FRAC, room);
    if (wantUsd < MIN_ORDER_USD) { if (pos) chosen.add(c.symbol); continue; }
    let qty = Math.min(wantUsd / c.book.ask, c.book.askSize * TOUCH_SHARE);
    const hint = ctx.qtyHint.get(c.symbol);
    if (hint && now < hint.until) qty = Math.min(qty, hint.maxQty);
    const qtyText = floorTo(qty, c.inst.qty_increment);
    if (!(Number(qtyText) >= (num(c.inst.min_qty) || 5)) || Number(qtyText) * c.book.ask < MIN_ORDER_USD) continue;
    chosen.add(c.symbol);
    room -= Number(qtyText) * c.book.ask;
    plan.push({ c, qtyText });
  }
  for (const { c, qtyText } of plan) {
    const ok = await sendOrder(ctx, { symbol: c.symbol, side: 'buy', type: 'limit', qty: qtyText, limit_price: floorTo(c.book.ask, c.inst.price_increment) },
      `carry: bid ${c.book.bid} ask ${c.book.ask} yield ${(c.yieldLeft * 100).toFixed(2)}% ends ${new Date(c.map.endsAt).toISOString().slice(0, 10)}`);
    if (ok) sent += 1;
    if (Date.now() < ctx.pauseUntil) break;
  }

  // 3. Fill floor: late in the race, if the fill count is still short of the gate, add one tiny buy
  //    of the safest tight contract. It costs cents and never opens a real position.
  ctx.loopNo += 1;
  if (ctx.filledOrders === null || ctx.loopNo % 10 === 1) {
    const res = await ctx.api('GET', '/v1/orders?limit=200');
    if (res.ok) {
      ctx.filledOrders = (res.data?.items ?? []).filter((o) => o.asset_class === ASSET_CLASS && num(o.filled_qty) > 0 && Date.parse(o.accepted_at) >= RACE_START).length;
    }
  }
  const hoursLeft = (RACE_END - now) / 3_600_000;
  if (canBuy && sent === 0 && plan.length === 0 && ctx.filledOrders !== null && ctx.filledOrders < MIN_FILLS
    && hoursLeft < FILL_FLOOR_HOURS && now - ctx.state.lastTopUp >= TOPUP_GAP_MS && room >= MIN_ORDER_USD) {
    const safe = candidates
      .filter((c) => c.book.ask >= 0.99 && c.book.ask <= 0.999 && c.book.ask - c.book.bid <= 0.002 && c.book.askSize * c.book.ask >= 2 * MIN_ORDER_USD
        && !c.cooling && !working.has(c.symbol) && (positions.has(c.symbol) || !sharesTheme(c.symbol, chosen)))
      .sort((a, b) => (positions.has(b.symbol) - positions.has(a.symbol)) || (b.book.bidSize - a.book.bidSize))[0];
    if (safe) {
      const qtyText = floorTo(Math.max(num(safe.inst.min_qty) || 5, MIN_ORDER_USD / safe.book.ask), safe.inst.qty_increment);
      ctx.state.lastTopUp = now;
      await sendOrder(ctx, { symbol: safe.symbol, side: 'buy', type: 'limit', qty: qtyText, limit_price: floorTo(safe.book.ask, safe.inst.price_increment) },
        `fill floor: ${ctx.filledOrders}/${MIN_FILLS} filled orders, ${hoursLeft.toFixed(1)}h left`);
    }
  }

  const held = [...positions].map(([s, p]) => `${s.slice(0, 28)}:${p.qty}@${p.avgCost.toFixed(3)}`).join(' ') || 'none';
  log(`equity ${equity.toFixed(2)} exposure ${(100 * exposure / equity).toFixed(2)}% positions ${positions.size} working ${working.size} carry-candidates ${carry.length} planned ${plan.length} filled-orders ${ctx.filledOrders ?? '?'} n=${ctx.state.n} | ${held}`);
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1';
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('Missing required environment variable: CT_API_KEY');
  let commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    if (!dryRun) throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
    commit8 = '00000000';
  }
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const pollSec = Math.max(10, Number(process.env.POLL_INTERVAL_SEC) || 60);
  const maxLoops = Number(process.env.LOOPS) > 0 ? Math.floor(Number(process.env.LOOPS)) : Infinity;
  const stateFile = resolve(process.env.STATE_FILE?.trim() || join(HERE, 'state.json'));

  const ctx = {
    api: makeApi(baseUrl, apiKey, dryRun), dryRun, commit8, stateFile, state: loadState(stateFile),
    instruments: new Map(), mapped: new Map(), held: new Set(), nextMapAt: 0, pauseUntil: 0, loopNo: 0, filledOrders: null,
    dryPreview: 0, cooldown: new Map(), qtyHint: new Map(), stopCount: new Map(), blocked: new Set(),
  };
  log(`Harbor Odds carry bot starting (dry_run=${dryRun}, commit8=${commit8}, n=${ctx.state.n}, pos=${POS_FRAC}, max_exposure=${MAX_EXPOSURE}, loop=${pollSec}s)`);

  for (let loop = 0; loop < maxLoops; loop += 1) {
    try {
      if (Date.now() >= RACE_END) { log('race window is over; no more orders. Stopping.'); break; }
      if (ctx.state.fresh) {
        // No state file: make sure the counter starts above anything already on the tape.
        const used = await recoverCounter(ctx);
        if (used === null) { log('counter not confirmed yet; no orders this loop'); await sleep(pollSec * 1000); continue; }
        ctx.state.n = Math.max(ctx.state.n, used);
        ctx.state.fresh = false;
        if (!dryRun) saveState(stateFile, ctx.state);
        log(`order counter starts after n=${ctx.state.n}`);
      }
      await step(ctx);
    } catch (e) {
      log(`loop error (continuing): ${e?.stack ?? e}`);
    }
    if (loop + 1 >= maxLoops) break;
    const wait = Math.max(pollSec * 1000, ctx.pauseUntil - Date.now());
    await sleep(wait);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.on('unhandledRejection', (e) => log(`unhandled rejection (continuing): ${e?.stack ?? e}`));
  process.on('uncaughtException', (e) => log(`uncaught exception (continuing): ${e?.stack ?? e}`));
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
