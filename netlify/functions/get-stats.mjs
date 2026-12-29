import { getStore } from "@netlify/blobs";

/**
 * get-stats — self-refreshing stats endpoint (OFFENSIVE LINE version) — Charlie Pe'a-Shropshire, Brown #64
 * ---------------------------------------------------------------------------
 * Offensive linemen don't accumulate individual stats, so we surface the TEAM
 * OFFENSE his line drives (total offense/game, pass & rush yards/game, first
 * downs, offensive TDs, games) plus Brown's most recent result.
 *
 * Source order (CFBD coverage of FCS/Ivy teams is thin):
 *   1. /stats/season?year&team             (season team totals)
 *   2. /games/teams?year&team              (sum of per-game team box scores)
 *   3. the same two calls for the PRIOR season (offseason / no data yet)
 * If all are empty, the page keeps its seeded official numbers (HTML fallback).
 *
 * Cached in Netlify Blobs "athlete-stats" under KEY; refreshed at most daily.
 * Requires CFBD_API_KEY (Site settings → Environment variables). Free tier is
 * 1,000 calls/month across ALL athlete sites — keep the 24h refresh.
 * ---------------------------------------------------------------------------
 */

const CFBD_BASE = "https://api.collegefootballdata.com";
const TEAM = "Brown";
const STORE = "athlete-stats";
const KEY = "charlie-pea-shropshire-v2";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

function currentSeason(d = new Date()) {
  return d.getUTCMonth() >= 7 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
}

async function cfbd(path, params, key) {
  const url = new URL(CFBD_BASE + path);
  for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" } });
  if (!res.ok) throw new Error(`CFBD ${path} → ${res.status}`);
  return res.json();
}

const val = (o, camel, snake) => o?.[camel] ?? o?.[snake];
const num = (v) => (v == null || v === "" || isNaN(Number(v)) ? null : Number(v));

// 1) /stats/season rows: { team, statName, statValue }
function fromSeasonRows(rows) {
  const get = (name) => {
    const r = (rows || []).find((x) => String(x.statName ?? x.stat_name ?? "").toLowerCase() === name.toLowerCase());
    return r ? num(r.statValue ?? r.stat_value ?? r.stat) : null;
  };
  return {
    games: get("games"), totalYds: get("totalYards"), passYds: get("netPassingYards"),
    rushYds: get("rushingYards"), firstDowns: get("firstDowns"), passTd: get("passingTDs"), rushTd: get("rushingTDs"),
  };
}

// 2) /games/teams: [{ id, teams:[{ team|school, stats:[{category, stat}] }] }]
function fromGameBoxes(games) {
  const t = { games: 0, totalYds: 0, passYds: 0, rushYds: 0, firstDowns: 0, passTd: 0, rushTd: 0 };
  let any = false;
  for (const g of games || []) {
    const side = (g.teams || []).find((x) => (x.team ?? x.school) === TEAM);
    if (!side || !Array.isArray(side.stats) || !side.stats.length) continue;
    const s = (c) => num(side.stats.find((x) => x.category === c)?.stat) ?? 0;
    t.games += 1; any = true;
    t.totalYds += s("totalYards"); t.passYds += s("netPassingYards"); t.rushYds += s("rushingYards");
    t.firstDowns += s("firstDowns"); t.passTd += s("passingTDs"); t.rushTd += s("rushingTDs");
  }
  return any ? t : null;
}

function toLine(t) {
  const perG = (v) => (v != null && t.games ? (v / t.games).toFixed(1) : null);
  const offTd = t.passTd != null || t.rushTd != null ? (t.passTd ?? 0) + (t.rushTd ?? 0) : null;
  const fmt = (v) => (v == null ? "—" : String(v));
  return [
    { label: "TOTAL OFF / G", value: fmt(perG(t.totalYds)) },
    { label: "PASS YDS / G", value: fmt(perG(t.passYds)) },
    { label: "RUSH YDS / G", value: fmt(perG(t.rushYds)) },
    { label: "1ST DOWNS", value: fmt(t.firstDowns) },
    { label: "OFF TD", value: fmt(offTd) },
    { label: "GAMES", value: fmt(t.games) },
  ];
}
const hasData = (line) => line.some((s) => s.value !== "—");

async function teamLine(season, key) {
  try {
    const line = toLine(fromSeasonRows(await cfbd("/stats/season", { year: season, team: TEAM }, key)));
    if (hasData(line)) return line;
  } catch (e) { console.error(e.message); }
  try {
    const t = fromGameBoxes(await cfbd("/games/teams", { year: season, team: TEAM }, key));
    if (t) { const line = toLine(t); if (hasData(line)) return line; }
  } catch (e) { console.error(e.message); }
  return null;
}

async function lastGameFor(season, key) {
  const sched = await cfbd("/games", { year: season, team: TEAM, seasonType: "both" }, key);
  const done = sched.filter((g) => val(g, "completed", "completed"))
    .sort((a, b) => new Date(val(b, "startDate", "start_date")) - new Date(val(a, "startDate", "start_date")));
  if (!done.length) return null;
  const g = done[0];
  const home = val(g, "homeTeam", "home_team") === TEAM;
  const us = home ? val(g, "homePoints", "home_points") : val(g, "awayPoints", "away_points");
  const them = home ? val(g, "awayPoints", "away_points") : val(g, "homePoints", "home_points");
  const opp = home ? val(g, "awayTeam", "away_team") : val(g, "homeTeam", "home_team");
  return {
    result: us > them ? "W" : us < them ? "L" : "T",
    score: `${TEAM} ${us} — ${opp} ${them}`,
    date: new Date(val(g, "startDate", "start_date")).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }),
  };
}

async function fetchFresh(key) {
  let season = currentSeason();
  let line = await teamLine(season, key);
  if (!line) { const prev = await teamLine(season - 1, key); if (prev) { line = prev; season = season - 1; } }
  let lastGame = await lastGameFor(currentSeason(), key).catch(() => null);
  if (!lastGame) lastGame = await lastGameFor(currentSeason() - 1, key).catch(() => null);
  return {
    updatedAt: new Date().toISOString(),
    season,
    scope: line ? `${season} Brown team offense — anchored by the line` : "Team stats updating",
    line: line || [],
    lastGame,
  };
}

function json(body) {
  return new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300, s-maxage=300", "Access-Control-Allow-Origin": "*" },
  });
}

export default async function handler() {
  const store = getStore(STORE);
  let cached = null;
  try { cached = await store.get(KEY, { type: "json" }); } catch { /* empty */ }
  const fresh = cached?.updatedAt && Date.now() - new Date(cached.updatedAt).getTime() < MAX_AGE_MS;
  if (cached && fresh) return json(cached);
  const key = process.env.CFBD_API_KEY;
  if (!key) return json(cached ?? { scope: "Stats unavailable", line: [], lastGame: null });
  try {
    const payload = await fetchFresh(key);
    if (payload.line.length || payload.lastGame || !cached) await store.setJSON(KEY, payload);
    return json(payload.line.length || !cached ? payload : cached);
  } catch (err) {
    console.error("Stats refresh failed:", err.message);
    return json(cached ?? { scope: "Stats updating…", line: [], lastGame: null });
  }
}
