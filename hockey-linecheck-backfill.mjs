// One-time: rebuild line freshness for past graded games from the hockey.json git history.
// For each game, use the hockey.json from the refresh that wrote its final pre-game snapshot (snapAt).
// Output: hockey-linestatus-backfill.json { gid: { TEAM: [code, linesPostedAt] } }
import fs from "node:fs";
import { execSync } from "node:child_process";

const FROM = process.env.FROM ?? "2026-11-27";
const picks = JSON.parse(fs.readFileSync("hockey-picks.json", "utf8"));
const commits = execSync("git log --format=%H\\ %cI -- hockey.json", { maxBuffer: 1 << 26 }).toString().trim().split("\n")
  .map((l) => { const [h, t] = l.split(" "); return { h, t: Date.parse(t) }; }).sort((a, b) => a.t - b.t);

const want = [];
for (const [date, day] of Object.entries(picks.days)) {
  if (date < FROM) continue;
  for (const [gid, g] of Object.entries(day.games)) if (g.graded && g.snapAt) want.push({ date, gid, g });
}
const cache = new Map();
const load = (h) => {
  if (!cache.has(h)) { try { cache.set(h, JSON.parse(execSync(`git show ${h}:hockey.json`, { maxBuffer: 1 << 28 }).toString())); } catch { cache.set(h, null); } }
  return cache.get(h);
};
function lineStatus(d, team, date, gid) { const r = lineStatus0(d, team, date, gid); const src = d.lines?.[team]?.dfo?.source ?? ""; return [...r, /^last game/i.test(src) ? "last" : /^projected/i.test(src) ? "proj" : src ? "beat" : ""]; }
function lineStatus0(d, team, date, gid) {
  const L = d.lines?.[team];
  if (!L || !L.F?.length) return ["none", null];
  const at = L.dfo?.updatedAt ?? null;
  if (d.players.some((p) => String(p.gid) === String(gid) && p.team === team && p.line == null)) return ["noline", at];
  if ([...L.F, ...L.D].some((u) => (u.miss ?? []).length)) return ["miss", at];
  if (!L.dfo) return ["nodfo", null];
  if (L.dfo.carried) return ["carried", at];
  const last = (L.source ?? []).find((s) => s.date < date);
  if (last && Date.parse(at) < Date.parse(last.start ?? last.date + "T23:00:00Z")) return ["stale", at];
  return ["fresh", at];
}
const out = {};
let ok = 0, skip = 0;
want.sort((a, b) => (a.g.snapAt < b.g.snapAt ? -1 : 1));
for (const { date, gid, g } of want) {
  const s = Date.parse(g.snapAt);
  // the refresh that wrote snapAt commits shortly after it; check the next few commits, then fall back to the last one before
  const i = commits.findIndex((c) => c.t >= s - 60e3);
  const cands = [...commits.slice(Math.max(0, i), i + 4), ...commits.slice(Math.max(0, i - 2), Math.max(0, i)).reverse()];
  let d = null;
  for (const c of cands) {
    const x = load(c.h);
    if (x && Math.abs(Date.parse(x.refreshedAt) - s) < 15 * 60e3 && x.players.some((p) => String(p.gid) === gid)) { d = x; break; }
  }
  if (!d) { skip++; continue; }
  out[gid] = { [g.away]: lineStatus(d, g.away, date, gid), [g.home]: lineStatus(d, g.home, date, gid) };
  ok++;
  if (cache.size > 40) cache.delete(cache.keys().next().value);
}
fs.writeFileSync("hockey-linestatus-backfill.json", JSON.stringify(out));
const tally = {};
for (const v of Object.values(out)) for (const [c, , k] of Object.values(v)) tally[c + "/" + k] = (tally[c + "/" + k] ?? 0) + 1;
console.log("games", want.length, "matched", ok, "skipped", skip, tally);
