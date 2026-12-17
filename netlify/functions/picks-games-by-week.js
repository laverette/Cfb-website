const { loadGamesByWeek, weekLockFromGames, loadWeekTiebreaker } = require("./db");
const { parseWeekId, invalidWeekIdPayload } = require("./_parseWeekId");

function json(statusCode, body, extraHeaders = {}) {
  return {
    statusCode,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  };
}

function publicTiebreaker(tb) {
  if (!tb || !tb.enabled || !tb.game) return null;
  const g = tb.game;
  return {
    enabled: true,
    gameId: Number(g.id),
    gameNumber: Number(g.game_number),
    homeTeamEspnId: g.home_team_espn_id,
    awayTeamEspnId: g.away_team_espn_id,
    homeTeamName: g.home_team_name,
    awayTeamName: g.away_team_name,
    homeTeamLogoUrl: g.home_team_logo_url,
    awayTeamLogoUrl: g.away_team_logo_url,
  };
}

exports.handler = async (event) => {
  if (event.httpMethod && event.httpMethod !== "GET") {
    return json(405, { error: "Method not allowed" });
  }

  const weekId = parseWeekId(event);
  if (weekId == null || !Number.isFinite(weekId) || weekId < 1) {
    return json(400, invalidWeekIdPayload(event));
  }

  try {
    const games = await loadGamesByWeek(weekId);
    const lock = weekLockFromGames(games);
    const tb = await loadWeekTiebreaker(weekId);
    return json(200, {
      games,
      picksLocked: lock.picksLocked,
      locksAt: lock.locksAt,
      tiebreaker: publicTiebreaker(tb),
    });
  } catch (err) {
    console.error("picks-games-by-week:", err);
    if (err.code === "NO_DATABASE_URL") {
      return json(500, { error: "Server misconfiguration" });
    }
    return json(500, { error: "Internal server error" });
  }
};
