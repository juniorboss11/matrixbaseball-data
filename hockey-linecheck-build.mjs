// Line freshness check for the Postgame Lab.
// For every graded game with a known line status, store each snapshot player's actual slot (from shift charts).
// Status: gp.ls in hockey-picks.json (written at snapshot time), else hockey-linestatus-backfill.json (one-time rebuild).
// Output hockey-linecheck.json { builtAt, games: { gid: { ls: { TEAM: [code, postedAt, srcKind] }, s: { pid: [slot, ppUnit] } | null } } }
import fs from "node:fs";

const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const picks = read("hockey-picks.json", { days: {} });
const back = read("hockey-linestatus-backfill.json", {});
const cache = read("hockey-season-cache.json", { games: {} });
const out = { builtAt: new Date().toISOString(), games: {} };
let n = 0, withSlots = 0;
for (const day of Object.values(picks.days)) for (const [gid, g] of Object.entries(day.games)) {
  if (!g.graded) continue;
  const ls = g.ls ?? back[gid];
  if (!ls) continue;
  const c = cache.games?.[gid];
  let s = null;
  if (c && c.p && Object.values(c.p).some((x) => x[8])) {
    s = {};
    for (const r of g.players) { const x = c.p[String(r[0])]; if (x) s[r[0]] = [x[8] || "", x[9] || 0]; }
    withSlots++;
  }
  out.games[gid] = { ls, s };
  n++;
}
fs.writeFileSync("hockey-linecheck.json", JSON.stringify(out));
console.log("linecheck games", n, "with slots", withSlots, (fs.statSync("hockey-linecheck.json").size / 1024).toFixed(0), "KB");
