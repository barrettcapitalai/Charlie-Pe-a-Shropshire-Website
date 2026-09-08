import { getStore } from "@netlify/blobs";

/**
 * get-stats — single self-refreshing stats endpoint (OFFENSIVE LINE version)
 * ---------------------------------------------------------------------------
 * Offensive linemen don't accumulate individual yardage, so for Charlie we
 * surface the TEAM OFFENSIVE PRODUCTION his line drives (total offense/game,
 * pass & rush yards/game, first downs, offensive TDs, games) plus the result
 * of Brown's most recent game. The line is the unit that makes these numbers
 * possible — that's the story for a center.
 *
 * Serves a cached copy and, when older than MAX_AGE (or empty), refreshes from
 * the CollegeFootballData (CFBD) API, saves it, and returns it. The first visit
 * after deploy fills the cache. No scheduled job, no manual seeding.
 *
 * Requires CFBD_API_KEY in Netlify → Site settings → Environment variables.
 * CFBD free tier = 1,000 calls/month TOTAL across all athletes' sites. With a
 * 24h refresh and ~2 calls each, this stays comfortably under the limit.
 * ---------------------------------------------------------------------------
 */

const CFBD_BASE = "https://api.collegefootballdata.com";
const TEAM = "Brown";
const STORE = "athlete-stats";
const KEY = "charlie-pea-shropshire";
const MAX_AGE_MS = 24 * 60 * 60 * 1000; // refresh at most once a day

function currentSeason(d = new Date()) {
  // CFB season spans Aug–Jan; Jan–Jul belongs to the prior year's season.
  return d.getUTCMonth() >= 7 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
}

async function cfbd(path, params, key) {
  const url = new URL(CFBD_BASE + path);
  for (const [k, v] of Object.entries(params)) {
    if (v != null) url.searchParams.set(k, v);
  }
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`CFBD ${path} → ${res.status}: ${await res.text()}`);
  return res.json();
}

function val(g, camel, snake) {
  return g[camel] ?? g[snake];
}

// /stats/season returns rows like { team, statName, statValue } (FBS + many FCS)
function statVal(rows, name) {
  const row = rows.find(
    (r) => String(r.statName ?? r.stat_name ?? "").toLowerCase() === name.toLowerCase()
  );
  if (!row) return null;
  const v = row.statValue ?? row.stat_value ?? row.stat;
  return v == null ? null : Number(v);
}

async function fetchFresh(key) {
  const season = currentSeason();

  const rows = await cfbd("/stats/season", { year: season, team: TEAM }, key);
  // One-time field check: console.log("sample row:", JSON.stringify(rows[0]));

  const games = statVal(rows, "games");
  const totalYds = statVal(rows, "totalYards");
  const passYds = statVal(rows, "netPassingYards");
  const rushYds = statVal(rows, "rushingYards");
  const firstDowns = statVal(rows, "firstDowns");
  const passTd = statVal(rows, "passingTDs");
  const rushTd = statVal(rows, "rushingTDs");

  const perG = (v) => (v != null && games ? (v / games).toFixed(1) : null);
  const offTd =
    passTd != null || rushTd != null ? (passTd ?? 0) + (rushTd ?? 0) : null;

  const fmt = (v) => (v == null ? "—" : String(v));
  const line = [
    { label: "TOTAL OFF / G", value: fmt(perG(totalYds)) },
    { label: "PASS YDS / G", value: fmt(perG(passYds)) },
    { label: "RUSH YDS / G", value: fmt(perG(rushYds)) },
    { label: "1ST DOWNS", value: fmt(firstDowns) },
    { label: "OFF TD", value: fmt(offTd) },
    { label: "GAMES", value: fmt(games) },
  ];

  const sched = await cfbd("/games", { year: season, team: TEAM, seasonType: "both" }, key);
  const completed = sched
    .filter((g) => val(g, "completed", "completed"))
    .sort(
      (a, b) =>
        new Date(val(b, "startDate", "start_date")) -
        new Date(val(a, "startDate", "start_date"))
    );

  let lastGame = null;
  if (completed.length) {
    const g = completed[0];
    const home = val(g, "homeTeam", "home_team") === TEAM;
    const us = home ? val(g, "homePoints", "home_points") : val(g, "awayPoints", "away_points");
    const them = home ? val(g, "awayPoints", "away_points") : val(g, "homePoints", "home_points");
    const opp = home ? val(g, "awayTeam", "away_team") : val(g, "homeTeam", "home_team");
    lastGame = {
      result: us > them ? "W" : us < them ? "L" : "T",
      score: `${TEAM} ${us} — ${opp} ${them}`,
      date: new Date(val(g, "startDate", "start_date")).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
      }),
    };
  }

  return {
    updatedAt: new Date().toISOString(),
    season,
    scope: `${season} team offense — anchored by the line`,
    line,
    lastGame,
  };
}

function json(body) {
  return new Response(JSON.stringify(body), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=300, s-maxage=300",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

export default async function handler() {
  const store = getStore(STORE);

  let cached = null;
  try {
    cached = await store.get(KEY, { type: "json" });
  } catch {
    /* cache empty */
  }

  const isFresh =
    cached?.updatedAt && Date.now() - new Date(cached.updatedAt).getTime() < MAX_AGE_MS;
  if (cached && isFresh) return json(cached);

  const key = process.env.CFBD_API_KEY;
  if (!key) {
    return json(cached ?? { scope: "Stats unavailable", line: [], lastGame: null });
  }

  try {
    const payload = await fetchFresh(key);
    await store.setJSON(KEY, payload);
    return json(payload);
  } catch (err) {
    console.error("Stats refresh failed:", err.message);
    return json(cached ?? { scope: "Stats updating…", line: [], lastGame: null });
  }
}
