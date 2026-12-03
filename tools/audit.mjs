// Booska Cycle Clock · data audit · @Booskapro · © All rights reserved
// Re-checks every top / bottom and every weekly close against real exchange data (USD spot only):
//   Bitstamp (since 2011) · Coinbase (since 2015) · Kraken (last 720 days)  →  daily median
// Run from GitHub Actions ("Booska data audit"). APPLY=1 writes the corrected numbers (old values kept in revisions).
import fs from "node:fs";
const DAY = 864e5, APPLY = process.env.APPLY === "1";
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(u, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(u, { headers: { "User-Agent": "booska-cycle-clock-audit" } }); if (r.ok) return await r.json(); console.error(u, r.status); }
    catch (e) { console.error(u, e.message); }
    await sleep(1500 * (i + 1));
  }
  throw new Error("failed " + u);
}
const day = t => Math.floor(t / DAY) * DAY, iso = t => new Date(t).toISOString().slice(0, 10);
const med = a => { const v = a.filter(x => x > 0).sort((x, y) => x - y), n = v.length; return !n ? null : n % 2 ? v[(n - 1) / 2] : (v[n / 2 - 1] + v[n / 2]) / 2; };

const src = { Bitstamp: new Map(), Coinbase: new Map(), Kraken: new Map() };
// Bitstamp: 1000 days per page
for (let s = Date.UTC(2011, 7, 18) / 1000; s * 1000 < Date.now(); ) {
  const j = await get(`https://www.bitstamp.net/api/v2/ohlc/btcusd/?step=86400&limit=1000&start=${s}`);
  const a = (j.data && j.data.ohlc) || []; if (!a.length) break;
  for (const k of a) src.Bitstamp.set(day(+k.timestamp * 1000), { h: +k.high, l: +k.low, c: +k.close });
  const last = +a[a.length - 1].timestamp; if (last <= s) break; s = last + 86400; await sleep(400);
}
// Coinbase: 300 days per request
for (let s = Date.UTC(2015, 0, 1); s < Date.now(); s += 300 * DAY) {
  const e = Math.min(s + 299 * DAY, Date.now());
  const j = await get(`https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400&start=${new Date(s).toISOString()}&end=${new Date(e).toISOString()}`);
  for (const k of j) src.Coinbase.set(day(k[0] * 1000), { h: +k[2], l: +k[1], c: +k[4] });
  await sleep(400);
}
// Kraken: last 720 days only
{ const j = await get("https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=1440"); const a = Object.values(j.result).find(Array.isArray);
  for (const k of a) src.Kraken.set(day(k[0] * 1000), { h: +k[2], l: +k[3], c: +k[4] }); }
for (const [n, m] of Object.entries(src)) { const ks = [...m.keys()].sort((a, b) => a - b); console.log(`${n}: ${m.size} days ${ks.length ? iso(ks[0]) + " → " + iso(ks.at(-1)) : ""}`); }

// daily median (drop a market that is >3% away from the others on that day)
const days = new Map();
for (const [n, m] of Object.entries(src)) for (const [t, v] of m) { if (!(v.h > 0 && v.l > 0 && v.c > 0)) continue; let d = days.get(t); if (!d) days.set(t, d = []); d.push({ n, ...v }); }
const D = [...days.entries()].sort((a, b) => a[0] - b[0]).map(([t, a]) => {
  const mc = med(a.map(x => x.c)); const g = a.length > 2 ? a.filter(x => Math.abs(x.c / mc - 1) < 0.03) : a;
  return { t, h: med(g.map(x => x.h)), l: med(g.map(x => x.l)), c: med(g.map(x => x.c)), by: Object.fromEntries(a.map(x => [x.n, x])), used: g.map(x => x.n) };
});
const label = u => (u.length > 1 ? "Median · " : "") + u.join(", ");

// ---- tops & bottoms ----
const ev = JSON.parse(fs.readFileSync("events.json", "utf8"));
const ex = ev.events.filter(e => e.type === "top" || e.type === "bottom").sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
const rows = [];
ex.forEach((e, i) => {
  const from = i ? day(Date.parse(ex[i - 1].t)) + DAY : Date.UTC(2013, 0, 1);
  const to = i < ex.length - 1 ? day(Date.parse(ex[i + 1].t)) - DAY : Date.now();
  const win = D.filter(d => d.t >= from && d.t <= to); if (!win.length) { rows.push({ id: e.id, note: "no exchange data" }); return; }
  const pick = e.type === "top" ? win.reduce((a, b) => (b.h > a.h ? b : a)) : win.reduce((a, b) => (b.l < a.l ? b : a));
  const p = Math.round(e.type === "top" ? pick.h : pick.l);
  const per = Object.fromEntries(Object.entries(pick.by).map(([n, v]) => [n, Math.round(e.type === "top" ? v.h : v.l)]));
  const r = { id: e.id, old: e.p, oldDate: String(e.t).slice(0, 10), new: p, newDate: iso(pick.t), diff: ((p / e.p - 1) * 100).toFixed(2) + "%", sources: per, src: label(pick.used) };
  rows.push(r);
  if (APPLY && (e.p !== p || !String(e.t).startsWith(iso(pick.t)) || e.src !== r.src)) {
    (e.revisions = e.revisions || []).push({ t: e.t, p: e.p, src: e.src || "?", until: new Date().toISOString() });
    e.p = p; if (!String(e.t).startsWith(iso(pick.t))) { e.t = iso(pick.t); e.precision = "day"; } e.src = r.src; e.verifiedAt = new Date().toISOString();
  }
});
console.log("\n=== TOPS / BOTTOMS (window = between neighbouring events) ===");
for (const r of rows) console.log(JSON.stringify(r));

// ---- weekly closes ----
const W = JSON.parse(fs.readFileSync("weekly.json", "utf8"));
const monday = t => { const d = new Date(day(t)); const k = (d.getUTCDay() + 6) % 7; return day(t) - k * DAY; };
const wk = new Map(); for (const d of D) { const m = monday(d.t); const w = wk.get(m); if (!w) wk.set(m, { t: m, o: d.c, h: d.h, l: d.l, c: d.c, n: 1, last: d.t }); else { w.h = Math.max(w.h, d.h); w.l = Math.min(w.l, d.l); w.c = d.c; w.n++; w.last = d.t; } } // real candles: intraday high/low
let n = 0, big = [], maxd = 0;
const FROM = Date.UTC(2014, 0, 1); // before 2014 Bitstamp was a thin market (Mt.Gox era) – the existing aggregate history is kept
const byYear = {};
for (const r of W) { const t = Date.parse(r[0] + "T00:00:00Z"); const w = wk.get(t); if (!w || w.n < 7 || t < FROM) continue; n++; const d = (r[4] / w.c - 1) * 100; if (Math.abs(d) > Math.abs(maxd)) maxd = d; if (Math.abs(d) > 1) { big.push([r[0], r[4], Math.round(w.c), d.toFixed(2) + "%"]); const y = r[0].slice(0, 4); byYear[y] = (byYear[y] || 0) + 1; } }
console.log(`\n=== WEEKLY CLOSES (2014 →) === compared ${n} weeks · max diff ${maxd.toFixed(2)}% · ${big.length} weeks off by >1%`);
console.log("  by year:", JSON.stringify(byYear));
for (const b of big.slice(0, 60)) console.log("  ", b.join("  "));
if (APPLY) {
  const full = [...wk.values()].filter(w => w.n === 7 && w.t >= FROM).sort((a, b) => a.t - b.t); let prev = null;
  for (const w of full) { if (prev) w.o = prev.c; w.h = Math.max(w.h, w.o, w.c); w.l = Math.min(w.l, w.o, w.c); prev = w; } // a candle always contains its open and close
  const byT = new Map(full.map(w => [iso(w.t), w]));
  const out = W.map(r => { const w = byT.get(r[0]); return w ? [r[0], ...[w.o, w.h, w.l, w.c].map(v => v >= 10 ? Math.round(v) : +v.toFixed(2))] : r; });
  for (const w of full) if (!W.some(r => r[0] === iso(w.t)) && w.t > Date.parse(W.at(-1)[0])) out.push([iso(w.t), ...[w.o, w.h, w.l, w.c].map(v => Math.round(v))]);
  fs.writeFileSync("weekly.json", JSON.stringify(out));
  ev.updated = new Date().toISOString(); fs.writeFileSync("events.json", JSON.stringify(ev, null, 1));
  console.log("\nAPPLIED: events.json + weekly.json rewritten from exchange medians (old event values kept in revisions)");
}
