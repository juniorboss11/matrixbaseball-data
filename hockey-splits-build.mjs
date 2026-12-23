// Rest (back-to-back) + line / linemate history, one row per player-game. The site does all the maths from these rows,
// so every number on a card equals the games listed behind it.
// hockey-splits.json = {
//   seasons: { prev, cur }, names: { pid: name },
//   games:   [[id, date, away, home, gA, gH, sogA, sogH, flags, season(0 prev,1 cur)], ...]  flags: 1 away on 2nd night, 2 home on 2nd night
//   groups:  [[pid, pid, pid] | [pid, pid], ...]   forward lines / D pairs, ids sorted
//   players: { pid: [[gameIdx, side, slot, groupIdx, g, a, sog, toiSec, togetherSec, gf, ga], ...] }  oldest first
// }  slot "" and groupIdx -1 = no regular line that game. togetherSec / gf / ga = the whole group on the ice at 5v5.
import fs from "node:fs";
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const OUT = "hockey-splits.json";
const cache = readJSON("hockey-season-cache.json", null);
if (!cache) { console.log("splits: no season cache"); process.exit(0); }
const all = Object.entries(cache.games).map(([id, g]) => ({ id: +id, ...g })).sort((a, b) => (a.d === b.d ? a.id - b.id : a.d < b.d ? -1 : 1));
const SE = [...new Set(all.map((g) => g.s))].sort().slice(-2);
const [prev, cur] = SE;
const dayN = (d) => Math.round(Date.parse(d + "T12:00:00Z") / 864e5);
const last = {};
const games = [], groups = [], gIdx = new Map(), players = {};
const active = new Set();
for (const g of all) if (g.s === cur) for (const pid of Object.keys(g.p)) active.add(pid);
for (const g of all) {
  if (!SE.includes(g.s)) continue;
  let fl = 0;
  [g.a, g.h].forEach((t, i) => { const n = dayN(g.d); if (last[t] === n - 1) fl |= 1 << i; last[t] = n; });
  const sog = [0, 0], line = {};
  for (const [pid, x] of Object.entries(g.p)) {
    if (x[1] === "G") continue;
    sog[x[0]] += x[4];
    if (x[8]) (line[x[0] + x[8]] ??= []).push(+pid);
  }
  const gi = games.length;
  games.push([g.id, g.d, g.a, g.h, g.sc?.[0] ?? null, g.sc?.[1] ?? null, sog[0], sog[1], fl, g.s === cur ? 1 : 0]);
  const on = new Map((g.u ?? []).map((u) => [`${u[0]}|${u[1]}`, u]));
  const grpOf = {};
  for (const [k, ids] of Object.entries(line)) {
    const D = k[1] === "D";
    if (ids.length !== (D ? 2 : 3)) continue;
    ids.sort((a, b) => a - b);
    const key = ids.join("-");
    if (!gIdx.has(key)) { gIdx.set(key, groups.length); groups.push(ids); }
    const u = on.get(`${k[0]}|${D ? "D" : "F"}${key}`);
    for (const p of ids) grpOf[p] = [gIdx.get(key), u?.[2] ?? 0, u?.[3] ?? 0, u?.[4] ?? 0];
  }
  for (const [pid, x] of Object.entries(g.p)) {
    if (x[1] === "G" || !active.has(pid) || !(x[5] > 0)) continue;
    const q = grpOf[pid] ?? [-1, 0, 0, 0];
    (players[pid] ??= []).push([gi, x[0], x[8] || "", q[0], x[2], x[3], x[4], x[5], q[1], q[2], q[3]]);
  }
}
// names for everyone in a kept row or group
const names = {}, H = readJSON("hockey.json", {}), T = readJSON("hockey-teams.json", {}), B = readJSON("hockey-box.json", {}), TL = readJSON("hockey-teamlog.json", {}), NC = readJSON("hockey-names-cache.json", {});
const src = {};
for (const [k, v] of Object.entries(NC)) if (v) src[k] = v;
for (const [k, v] of Object.entries(TL.names ?? {})) if (v) src[k] = v;
for (const [k, v] of Object.entries(T.names ?? {})) if (v?.[0]) src[k] = v[0];
for (const [k, v] of Object.entries(B.names ?? {})) if (v) src[k] = v;
for (const p of H.players ?? []) src[p.pid] = p.name;
let noName = 0;
for (const id of new Set([...Object.keys(players), ...groups.flat().map(String)])) { if (src[id]) names[id] = src[id]; else noName++; }
const body = { seasons: { prev, cur }, names, games, groups, players };
const old = readJSON(OUT, null);
if (old) delete old.builtAt;
if (old && JSON.stringify(old) === JSON.stringify(body)) console.log("splits: no change");
else fs.writeFileSync(OUT, JSON.stringify({ builtAt: new Date().toISOString(), ...body }));
console.log(OUT, (fs.statSync(OUT).size / 1024).toFixed(0), "KB", games.length, "games", Object.keys(players).length, "players", groups.length, "groups; no name", noName);
