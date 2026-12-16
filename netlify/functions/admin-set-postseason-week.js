/**
 * POST /api/admin/set-postseason-week
 * Body: { season_year | seasonYear, new_round?: boolean }
 *
 * Reuses this season's first postseason slate (week 16) or, when new_round
 * is true, the next open postseason week (17–20). Then sets it current.
 */
const { getSupabase, dbError } = require("./db");
const { json, parseJsonBody } = require("./_http");
const { requireAdmin } = require("./_auth");
const {
  POSTSEASON_WEEK_MIN,
  POSTSEASON_WEEK_MAX,
  isPostseasonWeekNumber,
  weekDisplayLabel,
} = require("./_lib/week-label");

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return json(405, { error: "Method not allowed" });
  }

  const authErr = requireAdmin(event);
  if (authErr) return authErr;

  const body = parseJsonBody(event);
  if (!body) return json(400, { error: "Invalid JSON body" });

  const seasonYear = parseInt(body.seasonYear ?? body.season_year, 10);
  if (!Number.isFinite(seasonYear) || seasonYear < 2000 || seasonYear > 2100) {
    return json(400, { error: "season_year is required" });
  }
  const newRound = Boolean(body.new_round ?? body.newRound);

  try {
    const supabase = getSupabase();
    const { data: existingRows, error: findErr } = await supabase
      .from("weeks")
      .select("id, week_number, season_year, start_date, end_date, is_completed")
      .eq("season_year", seasonYear)
      .gte("week_number", POSTSEASON_WEEK_MIN)
      .lte("week_number", POSTSEASON_WEEK_MAX)
      .order("week_number", { ascending: true });
    dbError(findErr);

    const rows = existingRows || [];
    const byNumber = new Map(rows.map((w) => [Number(w.week_number), w]));
    let week = newRound ? null : byNumber.get(POSTSEASON_WEEK_MIN) || null;
    let created = false;

    if (!week) {
      let next = POSTSEASON_WEEK_MIN;
      if (newRound) {
        while (byNumber.has(next) && next <= POSTSEASON_WEEK_MAX) next += 1;
      }
      if (!isPostseasonWeekNumber(next)) {
        return json(400, {
          error: `No open postseason round left for ${seasonYear} (weeks ${POSTSEASON_WEEK_MIN}–${POSTSEASON_WEEK_MAX} are in use).`,
        });
      }
      const { data: inserted, error: insErr } = await supabase
        .from("weeks")
        .insert({
          week_number: next,
          season_year: seasonYear,
          is_completed: false,
        })
        .select("id, week_number, season_year, start_date, end_date, is_completed")
        .single();
      dbError(insErr);
      week = inserted;
      created = true;
    }

    const { error: upsertErr } = await supabase.from("settings").upsert(
      {
        setting_key: "current_week_id",
        setting_value: String(week.id),
        updated_at: new Date().toISOString(),
      },
      { onConflict: "setting_key" }
    );
    dbError(upsertErr);

    const label = weekDisplayLabel(week.week_number);
    return json(200, {
      message: created
        ? `${label} created and set as the current week`
        : `${label} is now the current week`,
      created,
      label,
      season_type: "postseason",
      week: {
        id: week.id,
        week_number: week.week_number,
        season_year: week.season_year,
        start_date: week.start_date,
        end_date: week.end_date,
        is_completed: Boolean(week.is_completed),
        label,
        season_type: "postseason",
      },
    });
  } catch (err) {
    console.error("admin-set-postseason-week:", err);
    if (err.code === "NO_DATABASE_URL") {
      return json(500, { error: "Server misconfiguration" });
    }
    return json(500, { error: "Internal server error" });
  }
};
