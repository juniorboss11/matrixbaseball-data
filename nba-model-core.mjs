// NBA player prop model (shared by refresh-nba.mjs and nba-backtest.mjs).
// Projection = per-minute rate (season/L10/L5 blend) x projected minutes
//   x opponent allowed to his position group (per minute, shrunk) x game total / implied team points
//   x teammates-out split (measured with/without, shrunk) x back-to-back.
// Distribution: negative binomial with variance = phi * mean (phi per stat, calibrated by backtest, blended with the player's own spread).
export const STATS = ["pts", "reb", "ast", "fg3m", "stl", "blk"];
export const COMBOS = { pra: ["pts", "reb", "ast"], pr: ["pts", "reb"], pa: ["pts", "ast"], ra: ["reb", "ast"] };
// row = [side, id, starter, min, pts, reb, ast, fg3m, stl, blk, to, fga, fta]
const COL = { min: 3, pts: 4, reb: 5, ast: 6, fg3m: 7, stl: 8, blk: 9 };
export const PHI = { pts: 4.2, reb: 2.1, ast: 1.8, fg3m: 1.75, stl: 1.25, blk: 1.6, pra: 4.4, pr: 4.0, pa: 3.9, ra: 2.5 };
const PHI_INFL = 1.12; // projection error on top of the player's own game-to-game spread
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const grpOf = (p) => (p === "C" ? "C" : p === "F" ? "F" : "G");

/** Index the season box (games strictly before `asOf`). */
export function indexBox(box, asOf) {
  const games = Object.entries(box.games).filter(([, g]) => g.d < asOf).sort((a, b) => (a[1].d < b[1].d ? -1 : a[1].d > b[1].d ? 1 : 0));
  const pl = new Map();        // id -> [{gid, d, team, opp, home, st, min, pts...}]
  const teamG = new Map();     // team -> [{gid, d, ids:Set, pts, oppPts}]
  const allowed = new Map();   // team -> grp -> {min, pts, reb, ...}  (what opponents did vs this team)
  const lg = { G: {}, F: {}, C: {} };
  let ouSum = 0, ouN = 0, ptsSum = 0, ptsN = 0;
  for (const [gid, g] of games) {
    if (g.ou) { ouSum += g.ou; ouN++; }
    ptsSum += g.as + g.hs; ptsN += 2;
    for (const side of [0, 1]) {
      const team = side ? g.h : g.a, opp = side ? g.a : g.h;
      const rows = g.rows.filter((r) => r[0] === side);
      const tg = { gid, d: g.d, ids: new Set(rows.map((r) => r[1])), pts: side ? g.hs : g.as, oppPts: side ? g.as : g.hs, opp, home: side };
      if (!teamG.has(team)) teamG.set(team, []);
      teamG.get(team).push(tg);
      if (!allowed.has(opp)) allowed.set(opp, { G: {}, F: {}, C: {}, gp: 0 });
      const A = allowed.get(opp); A.gp++;
      for (const r of rows) {
        const grp = grpOf(box.names[r[1]]?.[1]);
        for (const k of ["min", ...STATS]) {
          A[grp][k] = (A[grp][k] ?? 0) + r[COL[k]];
          lg[grp][k] = (lg[grp][k] ?? 0) + r[COL[k]];
        }
        const o = { gid, d: g.d, team, opp, home: side, st: r[2], min: r[3] };
        for (const k of STATS) o[k] = r[COL[k]];
        if (!pl.has(r[1])) pl.set(r[1], []);
        pl.get(r[1]).push(o);
      }
    }
  }
  const avgOU = ouN ? ouSum / ouN : 227, avgTeamPts = ptsN ? ptsSum / ptsN : 113;
  return { games, pl, teamG, allowed, lg, avgOU, avgTeamPts };
}

/** Opponent factor per stat for a position group: per-minute allowed vs league, shrunk by games played. */
export function oppFactor(ix, opp, grp) {
  const A = ix.allowed.get(opp); const L = ix.lg[grp];
  const out = {};
  for (const k of STATS) {
    if (!A || !A[grp].min || !L.min) { out[k] = 1; continue; }
    const r = (A[grp][k] / A[grp].min) / (L[k] / L.min);
    const w = A.gp / (A.gp + 12);
    out[k] = clamp(1 + (r - 1) * w, 0.85, 1.17);
  }
  return out;
}
/** Rank 1..30 (1 = allows the most) of every team for grp/stat. */
export function oppRanks(ix) {
  const out = {};
  for (const grp of ["G", "F", "C"]) for (const k of STATS) {
    const arr = [...ix.allowed.keys()].map((t) => [t, oppFactor(ix, t, grp)[k]]).sort((a, b) => b[1] - a[1]);
    arr.forEach(([t], i) => { ((out[t] ??= {})[grp] ??= {})[k] = i + 1; });
  }
  return out;
}

const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
function win(gs) {
  if (!gs.length) return null;
  const o = { gp: gs.length, min: mean(gs.map((g) => g.min)) };
  for (const k of STATS) o[k] = mean(gs.map((g) => g[k]));
  for (const [c, parts] of Object.entries(COMBOS)) o[c] = parts.reduce((s, k) => s + o[k], 0);
  return o;
}
export { win as windowOf };
const valOf = (g, k) => (COMBOS[k] ? COMBOS[k].reduce((s, x) => s + g[x], 0) : g[k]);

/**
 * Model one player for a game.
 * ctx = { team, opp, home, ou, sp (home view), starter: true|false|null, outIds: Set of teammates out, b2b: bool }
 */
export function modelPlayer(ix, id, pos, ctx) {
  const gs = (ix.pl.get(id) ?? []).slice().reverse(); // most recent first
  if (!gs.length) return null;
  const S = gs, L10 = gs.slice(0, 10), L5 = gs.slice(0, 5);
  const totMin = (a) => a.reduce((s, g) => s + g.min, 0);
  // minutes
  let min = 0.2 * mean(S.map((g) => g.min)) + 0.35 * mean(L10.map((g) => g.min)) + 0.45 * mean(L5.map((g) => g.min));
  const starts = S.filter((g) => g.st), bench = S.filter((g) => !g.st);
  const notes = [];
  if (ctx.starter === true && starts.length >= 2 && L5.filter((g) => g.st).length < 3) {
    const m2 = mean(starts.map((g) => g.min)); if (m2 > min) { notes.push("starter"); min = 0.5 * min + 0.5 * m2; }
  } else if (ctx.starter === true && starts.length < 2 && L5.filter((g) => g.st).length < 3) { min *= 1.12; notes.push("starter"); }
  if (ctx.starter === false && L5.filter((g) => g.st).length >= 3 && bench.length >= 2) {
    const m2 = mean(bench.map((g) => g.min)); if (m2 < min) { notes.push("bench"); min = 0.5 * min + 0.5 * m2; }
  }
  // teammates out: measured with/without splits
  const tg = (ix.teamG.get(ctx.team) ?? []).filter((g) => g.ids.has(id)); // team games he played
  const tmOut = [];
  const fac = Object.fromEntries(STATS.map((k) => [k, 1]));
  let minFac = 1;
  for (const q of ctx.outIds ?? []) {
    const qg = ix.pl.get(q) ?? [];
    const qTeam = qg.filter((g) => g.team === ctx.team);
    if (qTeam.length < 3 || mean(qTeam.map((g) => g.min)) < 22) continue; // only rotation players matter
    const first = qTeam[0].d;
    const withG = tg.filter((g) => g.ids.has(q)), woG = tg.filter((g) => !g.ids.has(q) && g.d >= first);
    // all games he has missed since joining also count as "without" (even before the player in question's first game)
    const mine = (set) => gs.filter((g) => set.some((t) => t.gid === g.gid));
    const W = mine(withG), WO = mine(woG.length ? woG : tg.filter((g) => !g.ids.has(q)));
    const n = WO.length;
    const rec = { id: q, n, f: {} };
    if (n >= 1 && W.length >= 2) {
      // share of the blended baseline that already comes from games without him (avoid double counting)
      const woSet = new Set(WO.map((g) => g.gid));
      const share = (ws) => gs.reduce((s, g, i) => s + (woSet.has(g.gid) ? (ws[0] / S.length + (i < 10 ? ws[1] / L10.length : 0) + (i < 5 ? ws[2] / L5.length : 0)) : 0), 0);
      const fwRate = share([0.5, 0.3, 0.2]), fwMin = share([0.2, 0.35, 0.45]);
      const w = n / (n + 4);
      const mW = mean(W.map((g) => g.min)), mWO = mean(WO.map((g) => g.min));
      const mf = clamp(1 + ((mWO / Math.max(mW, 1)) - 1) * w * (1 - fwMin), 0.85, 1.3);
      minFac *= mf; rec.f.min = +mf.toFixed(3);
      for (const k of STATS) {
        const rW = W.reduce((s, g) => s + g[k], 0) / Math.max(1, totMin(W)), rWO = WO.reduce((s, g) => s + g[k], 0) / Math.max(1, totMin(WO));
        if (rW <= 0) continue;
        const f = clamp(1 + (rWO / rW - 1) * w * 0.8 * (1 - fwRate), 0.85, 1.3);
        fac[k] *= f; rec.f[k] = +f.toFixed(3);
      }
    } else {
      // no shared sample: small generic usage bump
      for (const k of ["pts", "ast", "fg3m"]) fac[k] *= 1.03;
      fac.reb *= 1.02; minFac *= 1.03; rec.generic = 1;
    }
    tmOut.push(rec);
  }
  minFac = clamp(minFac, 0.85, 1.35);
  for (const k of STATS) fac[k] = clamp(fac[k], 0.8, 1.45);
  min = Math.min(42, min * minFac);
  if (ctx.b2b) min *= 0.985;
  // blowout risk trims starters' minutes
  const teamSp = ctx.sp == null ? null : (ctx.home ? ctx.sp : -ctx.sp); // negative = his team favored
  if (teamSp != null && Math.abs(teamSp) >= 10 && min >= 28) { min *= 0.97; notes.push("blowout"); }

  // per-minute rates
  const rate = {};
  for (const k of STATS) {
    const r = (a) => a.reduce((s, g) => s + g[k], 0) / Math.max(1, totMin(a));
    rate[k] = 0.5 * r(S) + 0.3 * r(L10) + 0.2 * r(L5);
  }
  const grp = grpOf(pos);
  const opp = oppFactor(ix, ctx.opp, grp);
  // game environment
  let env = { pts: 1, reb: 1, ast: 1, fg3m: 1, stl: 1, blk: 1 }, implied = null;
  if (ctx.ou) {
    implied = teamSp == null ? ctx.ou / 2 : ctx.ou / 2 - teamSp / 2;
    const r = implied / ix.avgTeamPts;
    env = { pts: 1 + (r - 1) * 0.8, ast: 1 + (r - 1) * 0.6, fg3m: 1 + (r - 1) * 0.6, reb: 1 + (ctx.ou / ix.avgOU - 1) * 0.3, stl: 1, blk: 1 };
    for (const k of STATS) env[k] = clamp(env[k], 0.9, 1.1);
  }
  const mu = {};
  for (const k of STATS) mu[k] = Math.max(0.05, rate[k] * min * opp[k] * env[k] * fac[k] * 0.985);
  for (const [c, parts] of Object.entries(COMBOS)) mu[c] = parts.reduce((s, k) => s + mu[k], 0);
  // dispersion: blend league phi with player's own var/mean (L-season), shrunk
  const phi = {};
  for (const k of [...STATS, ...Object.keys(COMBOS)]) {
    const xs = S.map((g) => valOf(g, k)); const m = mean(xs);
    let own = PHI[k];
    if (xs.length >= 5 && m > 0.3) own = mean(xs.map((x) => (x - m) ** 2)) / m;
    const w = xs.length / (xs.length + 15);
    phi[k] = clamp(((1 - w) * PHI[k] + w * own) * PHI_INFL, 1.05, 7);
  }
  return {
    min: +min.toFixed(1),
    mu: Object.fromEntries(Object.entries(mu).map(([k, v]) => [k, +v.toFixed(2)])),
    phi: Object.fromEntries(Object.entries(phi).map(([k, v]) => [k, +v.toFixed(2)])),
    fx: {
      opp: Object.fromEntries(STATS.map((k) => [k, +opp[k].toFixed(3)])),
      env: Object.fromEntries(STATS.map((k) => [k, +env[k].toFixed(3)])),
      tm: Object.fromEntries(STATS.map((k) => [k, +fac[k].toFixed(3)])),
      minFac: +minFac.toFixed(3), implied: implied == null ? null : +implied.toFixed(1), grp, notes,
      tmOut,
    },
  };
}

/** P(X >= k) for negative binomial with mean mu and variance phi*mu (Poisson if phi<=1). */
export function pAtLeast(mu, phi, k) {
  if (k <= 0) return 1;
  if (!(mu > 0)) return 0;
  let cdf = 0;
  if (phi <= 1.0001) {
    let t = Math.exp(-mu);
    for (let i = 0; i < k; i++) { cdf += t; t *= mu / (i + 1); }
  } else {
    const r = mu / (phi - 1), p = 1 / phi; // success prob
    let t = Math.pow(p, r);
    for (let i = 0; i < k; i++) { cdf += t; t *= ((i + r) / (i + 1)) * (1 - p); }
  }
  return clamp(1 - cdf, 0, 1);
}
