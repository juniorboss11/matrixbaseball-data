// Team Games + Big Game Player data, built from the season cache (no per-game fetches).
// hockey-games.json = {
//   builtAt, today, cur, prev,
//   teams: { T: { rank, pct, gp, gd, rec:"W-L-OTL", tier } },            // today's standings (blended early season)
//   games: { gid: [d, s, away, home, as, hs, end("", "OT", "SO"), awayRank, homeRank, asog, hsog, goals[]] },
//     goal = [side(0 away/1 home), gameSec, scorer, a1, a2, str("e"|"p"|"s"|"n"), tag("L1".."L4"|"D1".."D3"|"PP1"|"PP2"|"")]
//   names: { pid: name },
//   bg: { pid: { c: [[gp,g,a,sog,toiSec] x tiers Elite/Top/Middle/Bottom/Basement], p: [...] } },    // per-player production by opponent tier
//   units: { T: { key: [[sec,gf,ga,sf,sa] x tiers] } },                      // current season 5v5 F trios / D pairs by opp tier
// }
// Top team = top 10 by points % on the day before the game; first 15 games blend in last season's final points %.
// Tie-break: goal differential. Tiers: 1-10 Top, 11-22 Middle, 23-32 Bottom.
import fs from "node:fs";

const WEB = "https://api-web.nhle.com/v1";
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchJSON(url, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 MatrixHockey" } });
      if (r.status === 404) return null;
      if (r.status === 429) { await sleep(1500 * (i + 1)); continue; }
      if (!r.ok) throw new Error(String(r.status));
      return await r.json();
    } catch { await sleep(700 * (i + 1)); }
  }
  return null;
}
const cache = readJSON("hockey-season-cache.json", null);
if (!cache) { console.log("games: no season cache"); process.exit(0); }

// ------------------------------------------------ standings by date (cached)
const SC_FILE = "hockey-standings-cache.json";
const SC = readJSON(SC_FILE, {}); // date -> { T: [ptsPct, gd, gp, w, l, otl] }
const seasons = (await fetchJSON(`${WEB}/standings-season`))?.seasons ?? [];
const seasonInfo = Object.fromEntries(seasons.map((s) => [String(s.id), s]));
const dayBefore = (d) => { const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() - 1); return x.toISOString().slice(0, 10); };
const todayET = new Date().toLocaleDateString("en-CA", { timeZone: "America/Toronto" });
async function standingsOn(date, force = false) {
  if (SC[date] && !force) return SC[date];
  const j = await fetchJSON(`${WEB}/standings/${date}`);
  const rows = j?.standings ?? [];
  if (rows.length < 30) return null;
  const out = {};
  for (const t of rows) out[t.teamAbbrev.default] = [t.pointPctg ?? 0, t.goalDifferential ?? 0, t.gamesPlayed ?? 0, t.wins ?? 0, t.losses ?? 0, t.otLosses ?? 0];
  SC[date] = out;
  return out;
}
const gameList = Object.entries(cache.games).filter(([, g]) => g.d && g.s);
const seasonIds = [...new Set(gameList.map(([, g]) => g.s))].sort();
// last season's final table for every season we cover (for the early-season blend)
const finals = {};
for (const s of seasonIds) {
  const prevId = String(Number(s.slice(0, 4)) - 1) + s.slice(0, 4);
  const end = seasonInfo[prevId]?.standingsEnd;
  if (end) finals[s] = await standingsOn(end);
}
const dates = [...new Set(gameList.map(([, g]) => dayBefore(g.d)))].sort();
let fetched = 0;
for (const d of dates) { if (!SC[d]) { await standingsOn(d); fetched++; await sleep(120); } }
await standingsOn(todayET, true);
fs.writeFileSync(SC_FILE, JSON.stringify(SC));
console.log("standings dates", dates.length, "fetched", fetched);

function rankTable(table, season) {
  if (!table) return null;
  const fin = finals[season] ?? {};
  const rows = Object.entries(table).map(([t, [pct, gd, gp, w, l, otl]]) => {
    const prevPct = fin[t]?.[0] ?? 0.5;
    const wCur = Math.min(1, gp / 15);
    return { t, pct: wCur * pct + (1 - wCur) * prevPct, raw: pct, gd, gp, rec: `${w}-${l}-${otl}` };
  });
  rows.sort((a, b) => b.pct - a.pct || b.gd - a.gd);
  const out = {};
  rows.forEach((r, i) => (out[r.t] = { ...r, rank: i + 1 }));
  return out;
}
// 5 tiers: 0 Elite 1-4, 1 Top 5-10, 2 Middle 11-22, 3 Bottom 23-28, 4 Basement 29-32
const tierOf = (rank) => (rank == null ? null : rank <= 4 ? 0 : rank <= 10 ? 1 : rank <= 22 ? 2 : rank <= 28 ? 3 : 4);
const rankCache = {};
function ranksBefore(d, s) {
  const k = dayBefore(d);
  if (!(k in rankCache)) {
    // the day before the season opener has no current table: use last season's final table
    let tab = SC[k];
    if (!tab || Object.values(tab).every((x) => x[2] === 0)) tab = finals[s] ? Object.fromEntries(Object.entries(finals[s]).map(([t, x]) => [t, [x[0], x[1], 0, 0, 0, 0]])) : null;
    rankCache[k] = rankTable(tab, s);
  }
  return rankCache[k];
}

// ------------------------------------------------ games + goals
const CUR = seasonIds[seasonIds.length - 1], PREV = seasonIds[seasonIds.length - 2];
const games = {}, need = new Set();
const bg = {}; // pid -> {c:[...], p:[...]}
const units = {};
const seq = {}; // pid -> [[date,g,a,sog]] current season
const blank = () => [0, 1, 2, 3, 4].map(() => [0, 0, 0, 0, 0]);
for (const [gid, g] of gameList) {
  if (!g.sc || g.sc[0] == null) continue;
  const R = ranksBefore(g.d, g.s);
  const ar = R?.[g.a]?.rank ?? null, hr = R?.[g.h]?.rank ?? null;
  const P = g.p ?? {};
  const sog = [0, 0];
  for (const x of Object.values(P)) if (x[1] !== "G") sog[x[0]] += x[4] ?? 0;
  const goals = [];
  for (const e of g.ev ?? []) {
    if (!e[4]) continue;
    const [side, scorer, , , , str, a1, a2, t] = e;
    const sp = P[scorer];
    const tag = str === "p" && sp?.[9] ? `PP${sp[9]}` : str === "e" || str === "n" ? sp?.[8] ?? "" : "";
    goals.push([side, t, scorer, a1 || 0, a2 || 0, str, tag]);
    [scorer, a1, a2].forEach((p) => p && need.add(p));
  }
  goals.sort((a, b) => a[1] - b[1]);
  const cnt = [goals.filter((x) => x[0] === 0).length, goals.filter((x) => x[0] === 1).length];
  const end = cnt[0] !== g.sc[0] || cnt[1] !== g.sc[1] ? "SO" : goals.length && goals[goals.length - 1][1] > 3600 ? "OT" : "";
  games[gid] = [g.d, g.s, g.a, g.h, g.sc[0], g.sc[1], end, ar, hr, sog[0], sog[1], goals];
  if (g.s === CUR) for (const [pid, x] of Object.entries(P)) if (x[1] !== "G") (seq[pid] ??= []).push([g.d, x[2] ?? 0, x[3] ?? 0, x[4] ?? 0]);
  // per-player production by opponent tier
  const key = g.s === CUR ? "c" : g.s === PREV ? "p" : null;
  if (!key) continue;
  for (const [pid, x] of Object.entries(P)) {
    if (x[1] === "G") continue;
    const opR = x[0] === 0 ? hr : ar, tr = tierOf(opR);
    if (tr == null) continue;
    const b = ((bg[pid] ??= {})[key] ??= blank())[tr];
    b[0]++; b[1] += x[2] ?? 0; b[2] += x[3] ?? 0; b[3] += x[4] ?? 0; b[4] += x[5] ?? 0;
  }
  if (key === "c") {
    for (const u of g.u ?? []) {
      const [sd, k, sec, gf, ga, sf, sa] = u;
      const team = sd === 0 ? g.a : g.h, tr = tierOf(sd === 0 ? hr : ar);
      if (tr == null) continue;
      const v = ((units[team] ??= {})[k] ??= blank())[tr];
      v[0] += sec; v[1] += gf; v[2] += ga; v[3] += sf; v[4] += sa;
    }
  }
}
for (const t of Object.keys(units)) for (const [k, v] of Object.entries(units[t])) if (v.reduce((a, x) => a + x[0], 0) < 600) delete units[t][k];

// ------------------------------------------------ streaks (current season, newest first)
// st[pid] = [ptStreak, goalStreak, ptDrought, goalDrought, l5pts, l5g, l10pts, l10g, lastDate, sog3Streak, l5gp, l10gp]
const st = {};
for (const [pid, xs] of Object.entries(seq)) {
  xs.sort((a, b) => (a[0] < b[0] ? 1 : -1));
  const run = (f) => { let n = 0; for (const x of xs) { if (!f(x)) break; n++; } return n; };
  const l5 = xs.slice(0, 5), l10 = xs.slice(0, 10), s = (a, i) => a.reduce((t, x) => t + (i === "p" ? x[1] + x[2] : x[i]), 0);
  st[pid] = [run((x) => x[1] + x[2] > 0), run((x) => x[1] > 0), run((x) => x[1] + x[2] === 0), run((x) => x[1] === 0), s(l5, "p"), s(l5, 1), s(l10, "p"), s(l10, 1), xs[0][0], run((x) => x[3] >= 3), l5.length, l10.length];
}

// ------------------------------------------------ names
const nameCache = readJSON("hockey-names-cache.json", {});
const T = readJSON("hockey-teams.json", {}), H = readJSON("hockey.json", {});
const names = {};
for (const p of H.players ?? []) names[p.pid] = p.name;
for (const [pid, v] of Object.entries(T.names ?? {})) if (!names[pid] && v?.[0]) names[pid] = v[0];
for (const [pid, v] of Object.entries(nameCache)) if (!names[pid] && v) names[pid] = v;
const missing = [...need].filter((id) => !names[id]);
for (const id of missing.slice(0, 200)) {
  const j = await fetchJSON(`${WEB}/player/${id}/landing`, 3);
  if (j?.firstName?.default) { names[id] = `${j.firstName.default} ${j.lastName.default}`; nameCache[id] = names[id]; }
  await sleep(150);
}
if (missing.length) fs.writeFileSync("hockey-names-cache.json", JSON.stringify(nameCache));
const outNames = Object.fromEntries([...need].map((id) => [id, names[id] ?? null]));

// ------------------------------------------------ today's table
const RT = rankTable(SC[todayET], CUR) ?? {};
const teams = Object.fromEntries(Object.entries(RT).map(([t, r]) => [t, { rank: r.rank, pct: +r.pct.toFixed(3), raw: +r.raw.toFixed(3), gp: r.gp, gd: r.gd, rec: r.rec, tier: tierOf(r.rank) }]));

const out = { builtAt: new Date().toISOString(), today: todayET, cur: CUR, prev: PREV, teams, games, names: outNames, bg, units, st };
fs.writeFileSync("hockey-games.json", JSON.stringify(out));
console.log("hockey-games.json", (fs.statSync("hockey-games.json").size / 1024).toFixed(0), "KB", Object.keys(games).length, "games; names looked up", missing.length);
