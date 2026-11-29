// NBA slate: today's (+ tomorrow's) games, Rotowire starting fives + injuries, ESPN injuries/odds,
// per-player model (nba-model-core.mjs) and windows. Writes nba.json and appends tip-off-locked
// snapshots to nba-picks.json (graded from nba-box.json once final).
import fs from "node:fs";
import { indexBox, modelPlayer, oppFactor, oppRanks, windowOf, STATS } from "./nba-model-core.mjs";

const ESPN = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba";
const TEAM_FIX = { GS: "GSW", NY: "NYK", SA: "SAS", NO: "NOP", UTAH: "UTA", WSH: "WAS", PHO: "PHX" };
const team = (a) => TEAM_FIX[a] ?? a;
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const etDate = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const addDays = (s, n) => { const d = new Date(s + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
async function getJSON(u) {
  for (let t = 0; t < 3; t++) {
    try { const r = await fetch(u); if (r.ok) return await r.json(); } catch { /* retry */ }
    await sleep(700 * (t + 1));
  }
  return null;
}
async function getText(u) {
  for (let t = 0; t < 3; t++) {
    try { const r = await fetch(u, { headers: { "User-Agent": "Mozilla/5.0 (Macintosh) MatrixEdge" } }); if (r.ok) return await r.text(); } catch { /* retry */ }
    await sleep(700 * (t + 1));
  }
  return null;
}
const norm = (s) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/\b(jr|sr|ii|iii|iv)\b\.?/g, "").replace(/[^a-z]/g, "");

const box = readJSON("nba-box.json", null);
if (!box) { console.log("nba: no box yet"); process.exit(0); }
const now = new Date();
const today = etDate(now);
const dates = [today, addDays(today, 1)];

// ------------------------------------------------------------ schedule
const games = {};
for (const day of dates) {
  const sb = await getJSON(`${ESPN}/scoreboard?dates=${day.replace(/-/g, "")}`);
  games[day] = [];
  for (const e of sb?.events ?? []) {
    if (e.season?.type !== 2 || etDate(e.date) !== day) continue;
    const c = e.competitions[0];
    const h = c.competitors.find((x) => x.homeAway === "home"), a = c.competitors.find((x) => x.homeAway === "away");
    const o = (c.odds ?? [])[0];
    let sp = null;
    if (o && typeof o.spread === "number") {
      const favHome = o.homeTeamOdds?.favorite === true || (o.details ?? "").startsWith(h.team.abbreviation + " ");
      sp = favHome ? -Math.abs(o.spread) : Math.abs(o.spread);
    }
    games[day].push({
      id: e.id, date: day, startUTC: e.date, state: e.status?.type?.state ?? "pre", detail: e.status?.type?.shortDetail ?? "",
      away: team(a.team.abbreviation), home: team(h.team.abbreviation), as: a.score != null ? +a.score : null, hs: h.score != null ? +h.score : null,
      ou: o?.overUnder ?? null, sp, line: o?.details ?? null,
    });
  }
  games[day].sort((x, y) => (x.startUTC < y.startUTC ? -1 : 1));
}

// ------------------------------------------------------------ Rotowire lineups (today)
const rw = {};
const html = await getText("https://www.rotowire.com/basketball/nba-lineups.php");
if (html) {
  const boxes = html.split('<div class="lineup__box">').slice(1);
  for (const b of boxes) {
    const abbr = [...b.matchAll(/lineup__abbr">(\w+)</g)].map((m) => m[1]);
    if (abbr.length < 2) continue;
    for (const [side, cls] of [[0, "is-visit"], [1, "is-home"]]) {
      const i = b.indexOf(`lineup__list ${cls}`); if (i < 0) continue;
      const j = b.indexOf("</ul>", i); const seg = b.slice(i, j);
      const status = /is-confirmed/.test(seg.slice(0, 400)) ? "confirmed" : /is-expected/.test(seg.slice(0, 400)) ? "expected" : "unknown";
      const mnp = seg.indexOf("MAY NOT PLAY");
      const startSeg = mnp > 0 ? seg.slice(0, mnp) : seg, outSeg = mnp > 0 ? seg.slice(mnp) : "";
      const re = /<li class="lineup__player ([^"]*)"[^>]*>\s*<div class="lineup__pos"[^>]*>(\w+)<\/div>\s*<a title="([^"]+)"[^>]*>[^<]*<\/a>\s*(?:<span class="lineup__inj">([^<]*)<\/span>)?/g;
      const starters = [...startSeg.matchAll(re)].map((m) => ({ pos: m[2], name: m[3].replace(/&#039;|&apos;/g, "'").replace(/&amp;/g, "&"), inj: m[4] ?? null, pct: +(m[1].match(/is-pct-play-(\d+)/)?.[1] ?? 100) }));
      const out = [...outSeg.matchAll(re)].map((m) => ({ pos: m[2], name: m[3].replace(/&#039;|&apos;/g, "'").replace(/&amp;/g, "&"), status: m[4] ?? "?", pct: +(m[1].match(/is-pct-play-(\d+)/)?.[1] ?? 0) }));
      rw[team(abbr[side])] = { status, starters, out };
    }
  }
}

// ------------------------------------------------------------ ESPN injuries (from each upcoming game's summary)
const espnInj = {}; // team -> [{id, name, status, detail}]
for (const g of games[today] ?? []) {
  if (g.state === "post") continue;
  const s = await getJSON(`${ESPN}/summary?event=${g.id}`);
  for (const t of s?.injuries ?? []) {
    espnInj[team(t.team.abbreviation)] = (t.injuries ?? []).map((i) => ({
      id: +i.athlete?.id, name: i.athlete?.displayName, status: i.details?.fantasyStatus?.abbreviation ?? i.status, detail: i.details?.type ?? "",
    }));
  }
  await sleep(120);
}

// ------------------------------------------------------------ players
const ix = indexBox(box, today);
const ranks = oppRanks(ix);
const lastTeam = new Map();
for (const [id, gs] of ix.pl) lastTeam.set(id, gs[gs.length - 1].team);
const teamPlayers = (t) => [...ix.pl.keys()].filter((id) => lastTeam.get(id) === t);
const posOf = (id) => box.names[id]?.[1] ?? "G";
const nameOf = (id) => box.names[id]?.[0] ?? String(id);

const teams = {};
const players = [];
for (const day of dates) {
  for (const g of games[day] ?? []) {
    for (const side of [0, 1]) {
      const T = side ? g.home : g.away, O = side ? g.away : g.home;
      const ids = teamPlayers(T);
      const tg = ix.teamG.get(T) ?? [];
      const lu = day === today ? rw[T] : null;
      const inj = day === today ? espnInj[T] ?? [] : [];
      const byNorm = new Map(ids.map((id) => [norm(nameOf(id)), id]));
      const findId = (n) => byNorm.get(norm(n)) ?? null;
      const outIds = new Set(), status = new Map();
      for (const o of lu?.out ?? []) { const id = findId(o.name); if (!id) continue; status.set(id, o.status); if (/out/i.test(o.status) || o.pct === 0) outIds.add(id); }
      for (const i of inj) { const id = ids.includes(i.id) ? i.id : findId(i.name); if (!id) continue; if (!status.has(id)) status.set(id, i.status); if (/^(O|OUT|Out)$/.test(i.status)) outIds.add(id); }
      const startIds = new Map();
      for (const s of lu?.starters ?? []) { const id = findId(s.name); if (id) startIds.set(id, s.pos); }
      const last = tg[tg.length - 1];
      const b2b = !!last && last.d === addDays(day, -1);
      if (!teams[T] || day === today) {
        const allow = {};
        for (const grp of ["G", "F", "C"]) allow[grp] = oppFactor(ix, T, grp);
        teams[T] = {
          gp: tg.length, ppg: +(tg.reduce((s, x) => s + x.pts, 0) / Math.max(1, tg.length)).toFixed(1),
          oppg: +(tg.reduce((s, x) => s + x.oppPts, 0) / Math.max(1, tg.length)).toFixed(1),
          allow, rank: ranks[T] ?? null, b2b,
          lineup: lu ? { status: lu.status, starters: lu.starters.map((s) => ({ ...s, id: findId(s.name) })), out: lu.out.map((o) => ({ ...o, id: findId(o.name) })) } : null,
          injuries: inj,
        };
      }
      // who to model: anyone on the team who played in its last 15 games, plus listed starters
      const recent = new Set(); tg.slice(-15).forEach((x) => x.ids.forEach((i) => recent.add(i)));
      for (const id of ids) {
        if (!recent.has(id) && !startIds.has(id)) continue;
        const gs = ix.pl.get(id);
        const lastIdx = tg.findIndex((x) => x.gid === gs[gs.length - 1].gid);
        const idle = lastIdx < 0 ? null : tg.length - 1 - lastIdx; // team games missed since his last appearance
        if (idle != null && idle >= 6 && !startIds.has(id) && !status.has(id)) continue; // out of the rotation for a while
        const starter = lu && lu.starters.length ? startIds.has(id) : null;
        const m = modelPlayer(ix, id, posOf(id), { team: T, opp: O, home: side, ou: g.ou, sp: g.sp, starter, outIds, b2b });
        if (!m) continue;
        const rev = gs.slice().reverse();
        // with / without the team's top rotation players (season)
        const wo = [];
        const mates = ids.filter((q) => q !== id).map((q) => ({ q, g: (ix.pl.get(q) ?? []).filter((x) => x.team === T) }))
          .filter((x) => x.g.length >= 3 && x.g.reduce((s, y) => s + y.min, 0) / x.g.length >= 24)
          .sort((a, b) => b.g.reduce((s, y) => s + y.min, 0) / b.g.length - a.g.reduce((s, y) => s + y.min, 0) / a.g.length);
        for (const { q } of mates.slice(0, 5)) {
          const myTeamG = tg.filter((x) => x.ids.has(id));
          const W = rev.filter((x) => myTeamG.find((t) => t.gid === x.gid)?.ids.has(q));
          const WO = rev.filter((x) => { const t = myTeamG.find((y) => y.gid === x.gid); return t && !t.ids.has(q); });
          if (!WO.length) { if (outIds.has(q)) wo.push({ id: q, name: nameOf(q), out: 1, n: 0, with: null, without: null }); continue; }
          const av = (a) => ({ gp: a.length, min: +windowOf(a).min.toFixed(1), pts: +windowOf(a).pts.toFixed(1), reb: +windowOf(a).reb.toFixed(1), ast: +windowOf(a).ast.toFixed(1), fg3m: +windowOf(a).fg3m.toFixed(1) });
          wo.push({ id: q, name: nameOf(q), out: outIds.has(q) ? 1 : 0, n: WO.length, with: W.length ? av(W) : null, without: av(WO) });
        }
        const rnd = (w) => (w ? Object.fromEntries(Object.entries(w).map(([k, v]) => [k, +(+v).toFixed(k === "gp" ? 0 : 1)])) : null);
        players.push({
          id, name: nameOf(id), team: T, opp: O, home: side, gid: g.id, date: day, pos: posOf(id),
          slot: startIds.get(id) ?? null, start: starter == null ? null : starter ? 1 : 0,
          status: status.get(id) ?? null, out: outIds.has(id) ? 1 : 0, idle,
          w: { s: rnd(windowOf(rev)), l10: rnd(windowOf(rev.slice(0, 10))), l5: rnd(windowOf(rev.slice(0, 5))) },
          log: rev.slice(0, 40).map((x) => [x.d, x.opp, x.home, x.st, x.min, x.pts, x.reb, x.ast, x.fg3m, x.stl, x.blk]),
          m: { ...m, fx: { ...m.fx, tmOut: m.fx.tmOut.map((t) => ({ ...t, name: nameOf(t.id) })) } },
          wo,
        });
      }
    }
  }
}

const out = {
  refreshedAt: now.toISOString(), today, dates, season: box.season,
  league: { avgOU: +ix.avgOU.toFixed(1), avgTeamPts: +ix.avgTeamPts.toFixed(1), games: ix.games.length },
  games, teams, players,
};
fs.writeFileSync("nba.json", JSON.stringify(out));
console.log("nba.json", (fs.statSync("nba.json").size / 1024).toFixed(0), "KB", players.length, "players", dates.map((d) => `${d}:${games[d].length}`).join(" "),
  "rotowire teams", Object.keys(rw).length, "espn inj teams", Object.keys(espnInj).length);

// ------------------------------------------------------------ snapshots (lock at tip-off) + grading
const picks = readJSON("nba-picks.json", { version: 1, days: {} });
for (const g of games[today] ?? []) {
  const day = (picks.days[today] ??= { games: {} });
  const started = g.state !== "pre" || now >= new Date(g.startUTC);
  const cur = day.games[g.id];
  if (cur?.locked) continue;
  const rows = players.filter((p) => p.gid === g.id && !p.out).map((p) => [p.id, p.name, p.team, p.pos, p.start, p.m.min,
    [p.m.mu.pts, p.m.mu.reb, p.m.mu.ast, p.m.mu.fg3m], [p.m.phi.pts, p.m.phi.reb, p.m.phi.ast, p.m.phi.fg3m, p.m.phi.pra, p.m.phi.pr, p.m.phi.pa, p.m.phi.ra]]);
  if (started) {
    if (cur) { cur.locked = true; cur.lockedAt = now.toISOString(); }
    continue; // never create a snapshot after tip
  }
  day.games[g.id] = { away: g.away, home: g.home, startUTC: g.startUTC, snapAt: now.toISOString(), locked: false, ou: g.ou, sp: g.sp, players: rows };
}
for (const [d, day] of Object.entries(picks.days)) {
  for (const [gid, sg] of Object.entries(day.games)) {
    if (sg.graded) continue;
    const bg = box.games[gid]; if (!bg) continue;
    sg.locked = true;
    sg.result = Object.fromEntries(bg.rows.map((r) => [r[1], [r[3], r[4], r[5], r[6], r[7]]]));
    sg.final = { away: bg.as, home: bg.hs }; sg.graded = true;
    void d;
  }
}
fs.writeFileSync("nba-picks.json", JSON.stringify(picks));
console.log("nba-picks.json", (fs.statSync("nba-picks.json").size / 1024).toFixed(0), "KB");
void STATS;
