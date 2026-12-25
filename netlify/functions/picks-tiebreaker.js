/**
 * GET /api/picks/tiebreaker?weekId= | ?seasonYear=
 * Public board of tiebreaker predictions. Others' scores stay hidden until the week locks.
 */
const { json } = require("./_http");
const {
  loadCurrentWeek,
  loadWeekTiebreakerBoard,
  loadSeasonTiebreakerBoard,
  getWeekPickLock,
} = require("./db");

exports.handler = async (event) => {
  if (event.httpMethod && event.httpMethod !== "GET") {
    return json(405, { error: "Method not allowed" });
  }

  const q = event.queryStringParameters || {};
  const weekId =
    q.weekId != null && String(q.weekId).trim() !== ""
      ? parseInt(String(q.weekId), 10)
      : null;
  const seasonYear =
    q.seasonYear != null && String(q.seasonYear).trim() !== ""
      ? parseInt(String(q.seasonYear), 10)
      : null;

  try {
    if (Number.isFinite(weekId) && weekId >= 1) {
      const lock = await getWeekPickLock(weekId);
      const board = await loadWeekTiebreakerBoard(weekId, {
        reveal: Boolean(lock.picksLocked),
      });
      return json(200, { ...board, locksAt: lock.locksAt || null, picksLocked: Boolean(lock.picksLocked) });
    }

    let year = Number.isFinite(seasonYear) ? seasonYear : null;
    if (year == null) {
      const current = await loadCurrentWeek();
      year = current && current.season_year != null ? Number(current.season_year) : null;
    }
    const board = await loadSeasonTiebreakerBoard(year);
    return json(200, board);
  } catch (err) {
    console.error("picks-tiebreaker:", err);
    if (err.code === "NO_DATABASE_URL") {
      return json(500, { error: "Server misconfiguration" });
    }
    return json(500, { error: "Internal server error" });
  }
};
