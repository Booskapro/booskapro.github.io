// Booska Cycle Clock · self-check · @Booskapro · © All rights reserved
// Runs after every robot run. If any rule is broken the run turns red (GitHub e-mails the owner) and the reason is printed.
import fs from "node:fs";
const DAY = 864e5, errs = [], ok = [];
const must = (cond, msg) => (cond ? ok : errs).push(msg);
const ev = JSON.parse(fs.readFileSync("events.json", "utf8")).events;
const W = JSON.parse(fs.readFileSync("weekly.json", "utf8"));
const st = JSON.parse(fs.readFileSync("status.json", "utf8"));
const html = fs.readFileSync("index.html", "utf8"), core = fs.readFileSync("core.js", "utf8");
const t0 = s => Date.parse(String(s).length <= 10 ? s + "T00:00:00Z" : s);
const monday = ms => { const d = new Date(ms), k = (d.getUTCDay() + 6) % 7; return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - k); };
const wk = new Map(W.map(r => [t0(r[0]), r]));
const now = Date.now(), ext = ev.filter(e => e.type === "top" || e.type === "bottom");

// 1) every top / bottom comes from exchange data (no hand-typed number)
for (const e of ext) must(/Bitstamp|Coinbase|Kraken/.test(e.src || ""), `${e.id}: source = ${e.src || "?"}`);
// 2) every top / bottom is the high / low of its weekly candle (closed weeks from 2014)
for (const e of ext) {
  if (e.status === "broken") continue;
  const m = monday(t0(e.t)), r = wk.get(m);
  if (m < Date.UTC(2014, 0, 1) && e.id !== "top-2013") continue;
  if (m + 7 * DAY > now) { ok.push(`${e.id}: current week (checked live in the browser)`); continue; }
  const v = r && (e.type === "top" ? r[2] : r[3]);
  must(r && Math.abs(v / e.p - 1) < 0.002, `${e.id}: event ${e.p} vs weekly ${e.type === "top" ? "high" : "low"} ${v}`);
}
// 3) one ATH, one current low
const tops = ext.filter(e => e.type === "top"), bots = ext.filter(e => e.type === "bottom" && e.status !== "broken");
const ath = Math.max(...tops.map(e => e.p)), wmax = Math.max(...W.map(r => r[2]));
must(Math.abs(wmax / ath - 1) < 0.002, `ATH ${ath} = highest weekly high ${wmax}`);
const lastTop = tops.at(-1), lastBot = bots.at(-1);
if (lastTop && lastBot && t0(lastBot.t) > t0(lastTop.t)) {
  const after = W.filter(r => t0(r[0]) + 7 * DAY <= now && t0(r[0]) >= monday(t0(lastTop.t)));
  const wmin = Math.min(...after.map(r => r[3]));
  must(lastBot.p <= wmin * 1.002, `current low ${lastBot.p} ≤ lowest closed weekly low since the top ${wmin}`);
}
// 4) weekly file is clean: sorted, one row per week, no gaps, no zeros, high ≥ open/close ≥ low
let prev = 0;
for (const r of W) {
  const t = t0(r[0]);
  if (prev && t - prev !== 7 * DAY) errs.push(`weekly gap/duplicate at ${r[0]}`);
  if (!(r[2] >= Math.max(r[1], r[4]) - 1e-9 && r[3] <= Math.min(r[1], r[4]) + 1e-9 && r[3] > 0)) errs.push(`weekly candle broken at ${r[0]}`);
  prev = t;
}
must(W.length > 800, `weekly rows ${W.length}`);
// 5) live price = median of several USD markets
must(/Median/.test(st.sources?.price || ""), `price source = ${st.sources?.price}`);
// 6) the page uses one formatter for every top/low label and no USDT market for the price
must(!/text:"(Top|Low) "\+usdK\(/.test(html), "chart labels use exact prices");
must(/const EXCH=\{/.test(core) && !/binance[^\n]*fetchPrice/i.test(core), "price = Coinbase/Kraken/Bitstamp median");

console.log(`✓ ${ok.length} checks passed`);
if (errs.length) { console.error("✗ " + errs.length + " problem(s):\n  - " + errs.join("\n  - ")); process.exit(1); }
