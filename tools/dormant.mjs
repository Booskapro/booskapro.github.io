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
const statusPx = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, "status.json"), "utf8")).price || null; } catch { return null; } })();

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
      for (const vin of tx.vin || []) {
        if (vin.is_coinbase || !vin.prevout) continue;
        const p = vin.prevout;
        // candidates: pay-to-pubkey (2009–2012 era) or an untouched 50 BTC block reward
        if (p.scriptpubkey_type !== "p2pk" && p.value !== 5e9) continue;
        let s = statusCache[vin.txid];
        if (!s) { s = statusCache[vin.txid] = await get(`/tx/${vin.txid}/status`); }
        if (!s || !s.block_time) continue;
        const age = (c.time - s.block_time * 1000) / YEAR;
        if (age < MIN_AGE) continue;
        st.items.push({ t: c.time, h: c.h, txid: tx.txid, from: vin.txid, fromH: s.block_height, fromT: s.block_time * 1000,
          btc: p.value / 1e8, age: Math.round(age * 10) / 10, type: p.scriptpubkey_type, px: statusPx });
      }
    }
    if (txs.length < 25 || c.start + 25 >= c.n) { st.last = c.h; st.cur = null; }
    else c.start += 25;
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
const cut = Date.now() - KEEP_DAYS * 864e5;
const seen = new Set();
st.items = st.items.filter((i) => i.t >= cut && !seen.has(i.txid + i.from) && seen.add(i.txid + i.from)).sort((a, b) => b.t - a.t).slice(0, 600);
st.updated = new Date().toISOString();
st.calls = calls;
fs.writeFileSync(FILE, JSON.stringify(st, null, 1));
console.log(`dormant: last block ${st.last}${st.cur ? " (in progress " + st.cur.h + "@" + st.cur.start + ")" : ""} · ${st.items.length} items · ${calls} calls · ${st.ok ? "ok" : "ERR " + st.err}`);
