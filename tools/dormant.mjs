// Dormant coins watcher (runs inside the robot, every ~10 min)
// Looks at every new block on mempool.space and records inputs that spend coins
// which had not moved for >= 10 years (mostly early-miner P2PK outputs, 50 BTC each).
// Writes dormant.json. Never throws: a failure here must not stop the main robot.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const FILE = path.join(ROOT, "dormant.json");
const HFILE = path.join(ROOT, "dormant_hist.json");
const API = "https://mempool.space/api";
const YEAR = 365.25 * 864e5;
const MIN_AGE = 10;            // years
const BUDGET_MS = 120e3;       // stop after ~100 s, continue next run
const MAX_CALLS = 600;
const KEEP_DAYS = 120;

const t0 = Date.now();
const NEW = [];          // indexes of coins found in this run (for Telegram)
const WMOVES = [];       // big-wallet moves found in this run
let calls = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(u, text) {
  for (let a = 0; a < 3; a++) {
    calls++;
    const r = await fetch(API + u, { headers: { "User-Agent": "booska-cycle-clock" } }).catch(() => null);
    if (r && r.ok) return text ? (await r.text()).trim() : r.json();
    if (r && r.status === 429) await sleep(3000 * (a + 1)); else await sleep(600);
  }
  throw new Error("mempool.space " + u);
}
const timeLeft = () => Date.now() - t0 < BUDGET_MS && calls < MAX_CALLS;

const st = (() => { try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return { v: 1, items: [] }; } })();
let statusPx = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, "status.json"), "utf8")).price || null; } catch { return null; } })();
// live price for the USD value in alerts (median of Coinbase, Kraken, Bitstamp; falls back to the archive price)
try {
  const q = async (u, f) => { try { const r = await fetch(u, { headers: { "User-Agent": "booska-cycle-clock" } }); return r.ok ? f(await r.json()) : null; } catch { return null; } };
  const v = (await Promise.all([
    q("https://api.coinbase.com/v2/prices/BTC-USD/spot", (j) => +j.data.amount),
    q("https://api.kraken.com/0/public/Ticker?pair=XBTUSD", (j) => +Object.values(j.result)[0].c[0]),
    q("https://www.bitstamp.net/api/v2/ticker/btcusd/", (j) => +j.last),
  ])).filter((x) => x > 1000).sort((a, b) => a - b);
  if (v.length) statusPx = Math.round(v[Math.floor(v.length / 2)]);
} catch {}

try {
  const tip = +(await get("/blocks/tip/height", true));
  if (!st.since) st.since = new Date().toISOString();
  if (!st.last) st.last = tip - 3;              // first run: start 3 blocks back, no big backfill
  if (tip - st.last > 30) { st.skipped = (st.skipped || 0) + (tip - 30 - st.last); st.last = tip - 30; st.cur = null; } // never fall far behind
  const statusCache = {};
  while (timeLeft()) {
    const h = st.cur ? st.cur.h : st.last + 1;
    if (h > tip) break;
    if (!st.cur) {
      const hash = await get("/block-height/" + h, true);
      const blk = await get("/block/" + hash);
      st.cur = { h, hash, time: blk.timestamp * 1000, n: blk.tx_count, start: 0 };
    }
    const c = st.cur;
    const txs = await get(`/block/${c.hash}/txs/${c.start}`);
    for (const tx of txs) {
      // big transactions (>= 500 BTC in): also check its 10 largest inputs, whatever their size
      const ins = (tx.vin || []).filter((v) => !v.is_coinbase && v.prevout);
      const big = ins.reduce((t, v) => t + v.prevout.value, 0) >= 5e10 ? new Set(ins.slice().sort((x, y) => y.prevout.value - x.prevout.value).slice(0, 10)) : null;
      for (const vin of tx.vin || []) {
        if (vin.is_coinbase || !vin.prevout) continue;
        const p = vin.prevout;
        if (big && big.has(vin) && p.scriptpubkey_type !== "p2pk" && p.value < 5e9) { /* checked below */ } else
        // candidates: pay-to-pubkey (2009–2012 era) or an untouched 50 BTC block reward
        if (p.scriptpubkey_type !== "p2pk" && p.value < 5e9) continue; // early-miner coins, or any single coin of >= 50 BTC
        let s = statusCache[vin.txid];
        if (!s) { s = statusCache[vin.txid] = await get(`/tx/${vin.txid}/status`); }
        if (!s || !s.block_time) continue;
        const age = (c.time - s.block_time * 1000) / YEAR;
        if (age < MIN_AGE) continue;
        NEW.push(st.items.length); st.items.push({ t: c.time, h: c.h, txid: tx.txid, from: vin.txid, fromH: s.block_height, fromT: s.block_time * 1000,
          btc: p.value / 1e8, age: Math.round(age * 10) / 10, type: p.scriptpubkey_type, px: statusPx });
      }
    }
    if (txs.length < 25 || c.start + 25 >= c.n) { st.last = c.h; st.cur = null; }
    else c.start += 25;
  }
  // ---- big dormant addresses (watchlist in tools/whales.txt), verified on mempool.space
  {
    const WF = path.join(ROOT, "whales.json");
    const W = (() => { try { return JSON.parse(fs.readFileSync(WF, "utf8")); } catch { return { v: 1, i: 0, a: {}, moves: [] }; } })();
    const list = fs.readFileSync(path.join(ROOT, "tools", "whales.txt"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => l.split(/\s+/));
    const tEnd = Date.now() + 40e3; let n = 0;
    while (Date.now() < tEnd && timeLeft() && n < list.length) {
      const [addr, label] = list[W.i % list.length]; W.i = (W.i + 1) % list.length; n++;
      const o = W.a[addr] || (W.a[addr] = { label: label || null });
      const a = await get("/address/" + addr); const cs = a.chain_stats || {};
      const bal = (cs.funded_txo_sum - cs.spent_txo_sum) / 1e8, outs = cs.spent_txo_count;
      if (o.outs != null && outs > o.outs) { // it sent coins: a movement
        const tx = (await get(`/address/${addr}/txs`)).find((t) => (t.vin || []).some((v) => v.prevout && v.prevout.scriptpubkey_address === addr));
        W.moves.unshift({ addr, label: o.label, t: tx && tx.status && tx.status.block_time ? tx.status.block_time * 1000 : Date.now(), btc: Math.round((o.bal - bal) * 1e4) / 1e4, asleepY: o.lastAct ? Math.round((Date.now() - o.lastAct) / YEAR * 10) / 10 : null, txid: tx ? tx.txid : null, h: tx && tx.status ? tx.status.block_height : null });
        WMOVES.push(W.moves[0]); o.lastOut = W.moves[0].t; o.scan = null;
      }
      o.bal = bal; o.outs = outs; o.ins = cs.funded_txo_count; o.chk = Date.now();
      // once: walk the history (newest -> oldest) for the first-in time and the last-out time
      if (!o.done && timeLeft()) {
        let after = o.scan || "", pages = 0;
        while (pages < 30 && timeLeft()) {
          const txs = await get(`/address/${addr}/txs/chain${after ? "/" + after : ""}`); pages++;
          for (const t of txs) {
            const bt = t.status && t.status.block_time ? t.status.block_time * 1000 : null; if (!bt) continue;
            if (o.lastOut == null && (t.vin || []).some((v) => v.prevout && v.prevout.scriptpubkey_address === addr)) o.lastOut = bt;
            o.firstIn = Math.min(o.firstIn || bt, bt);
          }
          if (txs.length < 25) { o.done = true; o.scan = null; break; }
          after = o.scan = txs[txs.length - 1].txid;
        }
      }
      o.lastAct = o.lastOut || o.firstIn || null;
    }
    W.moves = W.moves.slice(0, 200); W.updated = new Date().toISOString(); W.n = list.length;
    fs.writeFileSync(WF, JSON.stringify(W));
    console.log(`whales: ${Object.keys(W.a).length}/${list.length} known · ${Object.values(W.a).filter((x) => x.done).length} with full history · moves ${W.moves.length}`);
  }
  // ---- history: every 2009–2010 block reward (blocks 1–100,000), when (if ever) it moved and after how long.
  // Done a little each run with the budget left over; resumes where it stopped.
  const H = (() => { try { return JSON.parse(fs.readFileSync(HFILE, "utf8")); } catch { return { v: 1, next: 1, end: 100000, unspent: 0, unspentBtc: 0, checked: 0, moved: [] }; } })();
  if (!H.still) { Object.assign(H, { still: [], moved: [], next: 1, checked: 0, unspent: 0, unspentBtc: 0 }); } // v2: keep the list of rewards that never moved
  const day = (t) => Math.round((t - Date.UTC(2009, 0, 3)) / 864e5);
  // coins seen moving in new blocks: take them off the 'still asleep' list right away
  for (const i of st.items) if (i.fromH && i.fromH <= H.end) { const k = H.still.findIndex((x) => x[0] === i.fromH); if (k >= 0) { const x = H.still.splice(k, 1)[0]; H.unspent--; H.unspentBtc -= x[1]; H.moved.push([x[0], x[1], i.fromT, i.t, i.age, i.txid]); } }
  while (timeLeft() && H.next <= H.end) {
    const h = H.next;
    const hash = await get("/block-height/" + h, true);
    const txs = await get(`/block/${hash}/txs/0`);
    const cb = txs && txs[0];
    if (cb && cb.vout && cb.vout[0]) {
      const btc = cb.vout[0].value / 1e8, mined = (cb.status && cb.status.block_time || 0) * 1000;
      const os = await get(`/tx/${cb.txid}/outspends`);
      const o = os && os[0];
      if (o && o.spent && o.status && o.status.block_time) {
        const yrs = (o.status.block_time * 1000 - mined) / YEAR;
        if (yrs >= 5) H.moved.push([h, btc, mined, o.status.block_time * 1000, Math.round(yrs * 10) / 10, o.txid]);
      } else if (o && !o.spent) { H.unspent++; H.unspentBtc += btc; H.still.push([h, btc, day(mined)]); }
      H.checked++;
    }
    H.next = h + 1;
  }
  H.updated = new Date().toISOString();
  fs.writeFileSync(HFILE, JSON.stringify(H));
  console.log(`history: checked ${H.checked}/${H.end} early rewards · moved after >=5y: ${H.moved.length} · still unmoved: ${H.unspent}`);
  st.ok = true; st.err = null;
} catch (e) {
  st.ok = false; st.err = String(e.message || e).slice(0, 200);
}
// ---- Telegram alert (only if the secrets TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set)
{
  const TOK = process.env.TELEGRAM_BOT_TOKEN, CHAT = process.env.TELEGRAM_CHAT_ID;
  st.sent = st.sent || [];
  const fresh = NEW.map((i) => st.items[i]).filter((i) => i && Date.now() - i.t < 6 * 3600e3 && !st.sent.includes(i.txid + ":" + i.from)); // never send the same coin twice
  if (TOK && CHAT && (fresh.length || WMOVES.length)) {
    const M = ["Jan","Feb","Mar","Abr","May","Jun","Lul","Ogo","Seb","Okt","Nof","Dis"];
    const d = (t) => { const x = new Date(t); return `${x.getUTCDate()} ${M[x.getUTCMonth()]} ${x.getUTCFullYear()}`; };
    const usd = (v) => v >= 1e9 ? "$" + (v / 1e9).toFixed(2) + "B" : v >= 1e6 ? "$" + (v / 1e6).toFixed(2) + "M" : "$" + Math.round(v).toLocaleString("en-US");
    const nf = (v) => v.toLocaleString("en-US");
    const msgs = [];
    const usdFull = (v) => Math.round(v).toLocaleString("en-US") + " USD";
    // big transactions: one message per transaction (sum of its old coins); 50 BTC rewards: one per coin, like Whale Alert
    const byTx = {}; for (const i of fresh) (byTx[i.txid] = byTx[i.txid] || []).push(i);
    const one = [];
    for (const [txid, g] of Object.entries(byTx)) {
      if (g.length > 1 && g.some((x) => x.btc !== 50)) one.push({ ...g[0], btc: g.reduce((t, x) => t + x.btc, 0), age: Math.max(...g.map((x) => x.age)) });
      else one.push(...g);
    }
    for (const i of one.slice(0, 25)) msgs.push(
      `💤 A dormant address containing ${+i.btc.toFixed(4)} #BTC${i.px ? ` (${usdFull(i.btc * i.px)})` : ""} has just been activated after ${i.age.toFixed(1)} years!\n` +
      `<a href="https://mempool.space/tx/${i.txid}">Details</a>`);
    for (const m of WMOVES) msgs.push(
      `🐋 A dormant whale${m.label ? ` (${m.label})` : ""} has just moved ${nf(m.btc)} #BTC${statusPx ? ` (${usdFull(m.btc * statusPx)})` : ""}${m.asleepY ? ` after ${m.asleepY} years` : ""}!\n` +
      `<a href="${m.txid ? "https://mempool.space/tx/" + m.txid : "https://mempool.space/address/" + m.addr}">Details</a>`);
    let sent = 0;
    for (const text of msgs) {
      const r = await fetch(`https://api.telegram.org/bot${TOK}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: CHAT, text, parse_mode: "HTML", disable_web_page_preview: true }) }).catch(() => null);
      if (r && r.ok) sent++; else console.log("telegram: failed", r ? r.status : "network");
      await sleep(1100);
    }
    for (const i of fresh) st.sent.push(i.txid + ":" + i.from); st.sent = st.sent.slice(-2000);
    console.log(`telegram: sent ${sent}/${msgs.length}`);
  } else if (!TOK || !CHAT) console.log("telegram: off (no secrets)");
}
const cut = Date.now() - KEEP_DAYS * 864e5;
const seen = new Set();
st.items = st.items.filter((i) => i.t >= cut && !seen.has(i.txid + i.from) && seen.add(i.txid + i.from)).sort((a, b) => b.t - a.t).slice(0, 600);
st.updated = new Date().toISOString();
st.calls = calls;
fs.writeFileSync(FILE, JSON.stringify(st, null, 1));
console.log(`dormant: last block ${st.last}${st.cur ? " (in progress " + st.cur.h + "@" + st.cur.start + ")" : ""} · ${st.items.length} items · ${calls} calls · ${st.ok ? "ok" : "ERR " + st.err}`);
