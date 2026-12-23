// Keeps last night's board: when the day rolls over, the finished slate in hockey.json is saved to hockey-last.json
// before the refresh replaces it. Chances are reset to the ones locked at puck drop, then results are added as games are graded.
import fs from "node:fs";
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const H = readJSON(process.env.SRC ?? "hockey.json", null), P = readJSON("hockey-picks.json", { days: {} });
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
let L = readJSON("hockey-last.json", null); const before = JSON.stringify(L);
const d = Object.keys(H?.games ?? {}).filter((x) => x < today && H.games[x].length && H.players.some((p) => p.date === x)).sort().pop();
if (d && (!L || d > L.last)) {
  L = { ...H, last: d, today: d, dates: [d], games: { [d]: H.games[d] }, players: H.players.filter((p) => p.date === d), stacks: (H.stacks ?? []).filter((s) => s.date === d) };
  const ts = new Set(L.games[d].flatMap((g) => [g.away, g.home]));
  for (const k of ["teams", "lines"]) L[k] = Object.fromEntries(Object.entries(H[k]).filter(([t]) => ts.has(t)));
  console.log("last night: saved", d, L.players.length, "players");
}
if (L) {
  const day = P.days?.[L.last]?.games ?? {};
  for (const g of L.games[L.last]) { const f = day[g.id]?.final; if (f) { g.awayScore = f.away; g.homeScore = f.home; g.state = "OFF"; } }
  for (const p of L.players) {
    const gp = day[p.gid]; if (!gp) continue;
    const row = gp.players.find((r) => r[0] === p.pid);
    if (row) [p.m.p1, p.m.p2, p.m.g1, p.m.s3] = row.slice(6, 10);
    if (gp.graded) p.res = gp.result?.[p.pid] ?? 0; // [g, a, pts, sog, toiSec]; 0 = did not play
  }
  if (JSON.stringify(L) !== before) fs.writeFileSync("hockey-last.json", JSON.stringify(L));
  console.log("last night:", L.last, "results", L.players.filter((p) => p.res).length, "/", L.players.length);
}
