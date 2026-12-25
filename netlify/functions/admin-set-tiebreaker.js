/**
 * GET /api/admin/tiebreaker?weekId= — admin view of everyone's predictions (even before lock)
 * PUT /api/admin/tiebreaker
 * Body: { weekId, enabled: boolean, gameId?: number|null }
 * When enabled, gameId must be a game on that week. Clears other weeks'
 * tiebreaker in the same season so only one season-end game is active.
 */
const { getSupabase, dbError, loadGamesByWeek, loadWeekTiebreakerBoard } = require("./db");
const { json, parseJsonBody } = require("./_http");
const { requireAdmin } = require("./_auth");

exports.handler = async (event) => {
  const authErr = requireAdmin(event);
  if (authErr) return authErr;

  if (event.httpMethod === "GET") {
    const q = event.queryStringParameters || {};
    const weekId = parseInt(String(q.weekId ?? q.week_id ?? ""), 10);
    if (!Number.isFinite(weekId) || weekId < 1) {
      return json(400, { error: "weekId is required" });
    }
    try {
      const board = await loadWeekTiebreakerBoard(weekId, { reveal: true });
      return json(200, board);
    } catch (err) {
      console.error("admin-tiebreaker GET:", err);
      if (err.code === "NO_DATABASE_URL") {
        return json(500, { error: "Server misconfiguration" });
      }
      return json(500, { error: "Internal server error" });
    }
  }

  if (event.httpMethod !== "PUT" && event.httpMethod !== "POST") {
    return json(405, { error: "Method not allowed" });
  }

  const body = parseJsonBody(event);
  if (!body || typeof body !== "object") {
    return json(400, { error: "Invalid JSON body" });
  }

  const weekId = parseInt(String(body.weekId ?? body.week_id ?? ""), 10);
  if (!Number.isFinite(weekId) || weekId < 1) {
    return json(400, { error: "weekId is required" });
  }

  const enabled = Boolean(body.enabled);
  const gameIdRaw = body.gameId ?? body.game_id ?? null;
  const gameId =
    gameIdRaw == null || gameIdRaw === ""
      ? null
      : parseInt(String(gameIdRaw), 10);

  try {
    const supabase = getSupabase();
    const { data: week, error: weekErr } = await supabase
      .from("weeks")
      .select("id, week_number, season_year, tiebreaker_game_id")
      .eq("id", weekId)
      .maybeSingle();
    dbError(weekErr);
    if (!week) {
      return json(404, { error: "Week not found" });
    }

    let tiebreakerGameId = null;
    if (enabled) {
      if (!Number.isFinite(gameId) || gameId < 1) {
        return json(400, { error: "gameId is required when enabling the tiebreaker" });
      }
      const games = await loadGamesByWeek(weekId);
      const match = games.find((g) => Number(g.id) === gameId);
      if (!match) {
        return json(400, { error: "gameId must belong to the selected week" });
      }
      tiebreakerGameId = gameId;

      // One season-end tiebreaker week at a time.
      const { error: clearErr } = await supabase
        .from("weeks")
        .update({ tiebreaker_game_id: null })
        .eq("season_year", week.season_year)
        .neq("id", weekId);
      dbError(clearErr);
    }

    const { data: updated, error: updErr } = await supabase
      .from("weeks")
      .update({ tiebreaker_game_id: tiebreakerGameId })
      .eq("id", weekId)
      .select("id, week_number, season_year, tiebreaker_game_id")
      .maybeSingle();
    dbError(updErr);

    return json(200, {
      week: {
        id: updated.id,
        week_number: updated.week_number,
        season_year: updated.season_year,
        tiebreaker_game_id: updated.tiebreaker_game_id,
        tiebreakerEnabled: Boolean(updated.tiebreaker_game_id),
      },
      message: enabled
        ? "Season-end tiebreaker enabled for this week"
        : "Season-end tiebreaker cleared for this week",
    });
  } catch (err) {
    console.error("admin-set-tiebreaker:", err);
    if (err.code === "NO_DATABASE_URL") {
      return json(500, { error: "Server misconfiguration" });
    }
    if (err.code === "PGRST204" || /tiebreaker_game_id/i.test(String(err.message || ""))) {
      return json(500, {
        error: "Database missing tiebreaker columns. Run sql/week_tiebreaker_schema.sql.",
      });
    }
    return json(500, { error: "Internal server error" });
  }
};
