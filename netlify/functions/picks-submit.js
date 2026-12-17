/**
 * POST /api/picks/submit
 * Body: {
 *   weekId,
 *   picks: [{ gameId?, gameNumber?, pickedTeamEspnId }],
 *   tiebreaker?: { predictedAwayScore, predictedHomeScore }
 * }
 * One set per user per week. New submissions close at 1:00 PM Central on
 * Saturday; users who already submitted may keep editing afterward.
 * When the week has a season-end tiebreaker game, both predicted scores are required.
 */
const { submitUserPicks } = require("./db");
const { json, parseJsonBody } = require("./_http");
const { requireAuth } = require("./_auth");

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return json(405, { error: "Method not allowed" });
  }

  const auth = requireAuth(event);
  if (auth.statusCode) return auth;

  const userId = parseInt(String(auth.payload.userId), 10);
  if (!Number.isFinite(userId) || userId < 1) {
    return json(401, { error: "Authentication required" });
  }

  const body = parseJsonBody(event);
  if (!body || typeof body !== "object") {
    return json(400, { message: "Invalid JSON body" });
  }

  const weekId = parseInt(String(body.weekId ?? body.week_id ?? ""), 10);
  if (!Number.isFinite(weekId) || weekId < 1) {
    return json(400, { message: "weekId is required" });
  }

  const picks = Array.isArray(body.picks) ? body.picks : [];
  if (!picks.length) {
    return json(400, { message: "picks are required" });
  }

  const tiebreaker = body.tiebreaker ?? body.tieBreaker ?? null;

  try {
    const result = await submitUserPicks({ userId, weekId, picks, tiebreaker });
    return json(200, {
      message: result.updated ? "Picks updated" : "Picks submitted successfully",
      saved: result.saved,
      updated: Boolean(result.updated),
      locksAt: result.locksAt || null,
      tiebreakerSaved: Boolean(result.tiebreakerSaved),
      errors: 0,
    });
  } catch (err) {
    console.error("picks-submit:", err);
    if (err.code === "PICKS_LOCKED") {
      return json(400, {
        message:
          "New picks are closed. The deadline is 1:00 PM Central on Saturday. If you already submitted, you can still edit.",
        code: "PICKS_LOCKED",
        locksAt: err.locksAt || null,
      });
    }
    if (err.code === "ALREADY_SUBMITTED") {
      return json(400, {
        message: "You have already submitted picks for this week. Only one submission per week is allowed.",
        code: "ALREADY_SUBMITTED",
      });
    }
    if (
      err.code === "INCOMPLETE_PICKS" ||
      err.code === "NO_GAMES" ||
      err.code === "MISSING_TIEBREAKER"
    ) {
      return json(400, { message: err.message, code: err.code });
    }
    if (err.code === "NO_DATABASE_URL") {
      return json(500, { message: "Server misconfiguration" });
    }
    return json(500, { message: "Internal server error" });
  }
};
