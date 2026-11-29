// NBA season box scores from ESPN (site.api.espn.com), cached incrementally.
// nba-box.json = {
//   builtAt, season, dates: { "YYYY-MM-DD": true when every game that day is final },
//   names: { espnId: [name, pos G/F/C] },
//   games: { eventId: { d, a, h, as, hs, ou, sp, ot, rows: [[side 0 away/1 home, id, starter 0/1, min, pts, reb, ast, fg3m, stl, blk, to, fga, fta]] } }
// }
// Only regular-season games (season.type 2). New finals are added each run; finished dates are never re-fetched.
import fs from "node:fs";

const SEASON_START = process.env.NBA_SEASON_START || "2026-10-20";
const ESPN = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba";
export const TEAM_FIX = { GS: "GSW", NY: "NYK", SA: "SAS", NO: "NOP", UTAH: "UTA", WSH: "WAS", PHO: "PHX" };
const team = (a) => TEAM_FIX[a] ?? a;
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const etDate = (iso) => new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
async function getJSON(u) {
  for (let t = 0; t < 3; t++) {
    try { const r = await fetch(u); if (r.ok) return await r.json(); if (r.status === 404) return null; } catch { /* retry */ }
    await sleep(800 * (t + 1));
  }
  return null;
}

const box = readJSON("nba-box.json", { season: "2026-27", dates: {}, names: {}, games: {} });
const today = etDate(new Date().toISOString());
const days = [];
for (let d = new Date(SEASON_START + "T12:00:00Z"); ; d.setUTCDate(d.getUTCDate() + 1)) {
  const s = d.toISOString().slice(0, 10);
  if (s > today) break;
  days.push(s);
}
let added = 0, fetchedDays = 0;
for (const day of days) {
  if (box.dates[day]) continue;
  const sb = await getJSON(`${ESPN}/scoreboard?dates=${day.replace(/-/g, "")}`);
  fetchedDays++;
  if (!sb) continue;
  let allFinal = true;
  for (const e of sb.events ?? []) {
    if (e.season?.type !== 2) continue;
    if (etDate(e.date) !== day) continue;
    const done = e.status?.type?.completed && e.status?.type?.state === "post";
    if (!done) { if (e.status?.type?.name !== "STATUS_POSTPONED" && e.status?.type?.name !== "STATUS_CANCELED") allFinal = false; continue; }
    if (box.games[e.id]) continue;
    const s = await getJSON(`${ESPN}/summary?event=${e.id}`);
    await sleep(150);
    if (!s?.boxscore?.players?.length) { allFinal = false; continue; }
    const comp = s.header?.competitions?.[0] ?? e.competitions[0];
    const cs = comp.competitors;
    const home = cs.find((c) => c.homeAway === "home"), away = cs.find((c) => c.homeAway === "away");
    const hAb = team(home.team.abbreviation), aAb = team(away.team.abbreviation);
    const pc = (s.pickcenter ?? [])[0];
    let sp = null;
    if (pc && typeof pc.spread === "number") {
      // spread from the home team's view (negative = home favored)
      const favHome = pc.homeTeamOdds?.favorite === true;
      sp = favHome ? -Math.abs(pc.spread) : Math.abs(pc.spread);
    }
    const g = { d: day, a: aAb, h: hAb, as: +away.score || 0, hs: +home.score || 0, ou: pc?.overUnder ?? null, sp,
      ot: Math.max(0, ((comp.status?.period ?? e.status?.period ?? 4) - 4)), rows: [] };
    for (const t of s.boxscore.players) {
      const side = team(t.team.abbreviation) === hAb ? 1 : 0;
      const st = t.statistics?.[0]; if (!st) continue;
      const L = st.labels; const ix = (k) => L.indexOf(k);
      const iMIN = ix("MIN"), iPTS = ix("PTS"), iREB = ix("REB"), iAST = ix("AST"), i3 = ix("3PT"), iSTL = ix("STL"), iBLK = ix("BLK"), iTO = ix("TO"), iFG = ix("FG"), iFT = ix("FT");
      for (const a of st.athletes ?? []) {
        if (!a.stats?.length || a.didNotPlay) continue;
        const min = parseInt(a.stats[iMIN], 10) || 0;
        if (min <= 0) continue;
        const n = (i) => parseInt(a.stats[i], 10) || 0;
        const made = (i) => parseInt(String(a.stats[i]).split("-")[0], 10) || 0;
        const att = (i) => parseInt(String(a.stats[i]).split("-")[1], 10) || 0;
        const id = +a.athlete.id;
        box.names[id] = [a.athlete.displayName, a.athlete.position?.abbreviation ?? "-"];
        g.rows.push([side, id, a.starter ? 1 : 0, min, n(iPTS), n(iREB), n(iAST), made(i3), n(iSTL), n(iBLK), n(iTO), att(iFG), att(iFT)]);
      }
    }
    box.games[e.id] = g; added++;
  }
  if (allFinal && day < today) box.dates[day] = true;
}
box.builtAt = new Date().toISOString();
fs.writeFileSync("nba-box.json", JSON.stringify(box));
console.log("nba-box.json", (fs.statSync("nba-box.json").size / 1024).toFixed(0), "KB", Object.keys(box.games).length, "games; +", added, "new; days fetched", fetchedDays);
