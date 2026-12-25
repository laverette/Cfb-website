/**
 * Shared Supabase client for Netlify Functions (one client per warm isolate).
 * The project URL is public and has a default. Set SUPABASE_SERVICE_ROLE_KEY
 * in Netlify / local .env. Service role is server-only and bypasses RLS.
 */
const { createClient } = require("@supabase/supabase-js");
const { weekScopeLabel } = require("./_lib/week-label");
const {
  parseTiebreakerScores,
  scoreDistance,
  compareTiebreakerDistance,
  rankTiebreakerPredictions,
} = require("./_lib/tiebreaker");

const GLOBAL_CLIENT_KEY = "__cfb_supabase_client__";
const DEFAULT_SUPABASE_URL = "https://nkxitcvsqnmcsvvkndyx.supabase.co";

const USER_COLS =
  "id, username, email, password_hash, display_name, avatar_url, bio, role, created_at";

function stripWrappingQuotes(value) {
  return String(value || "")
    .trim()
    .replace(/^['"]+|['"]+$/g, "")
    .trim();
}

function normalizeSupabaseUrl(raw) {
  let url = stripWrappingQuotes(raw);
  url = url.replace(/\/+$/, "");
  url = url.replace(/\/rest\/v1$/i, "");
  return url;
}

function normalizeSupabaseKey(raw) {
  return stripWrappingQuotes(raw).replace(/^Bearer\s+/i, "").trim();
}

function getSupabaseConfig() {
  const url = normalizeSupabaseUrl(process.env.SUPABASE_URL) || DEFAULT_SUPABASE_URL;
  const key = normalizeSupabaseKey(process.env.SUPABASE_SERVICE_ROLE_KEY);
  return { url, key };
}

function hasSupabase() {
  const { url, key } = getSupabaseConfig();
  return Boolean(url && key);
}

function getSupabase() {
  const { url, key } = getSupabaseConfig();
  if (!url || !key) {
    const err = new Error("Supabase is not configured");
    err.code = "NO_DATABASE_URL";
    throw err;
  }
  if (!globalThis[GLOBAL_CLIENT_KEY]) {
    globalThis[GLOBAL_CLIENT_KEY] = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return globalThis[GLOBAL_CLIENT_KEY];
}

function dbError(error) {
  if (!error) return;
  const err = new Error(error.message || "Database error");
  err.code = error.code || "DB_ERROR";
  err.details = error.details;
  err.hint = error.hint;
  throw err;
}

async function selectAllPages(makeQuery, pageSize = 1000) {
  const rows = [];
  let from = 0;
  for (;;) {
    const { data, error } = await makeQuery().range(from, from + pageSize - 1);
    dbError(error);
    if (!data || !data.length) break;
    rows.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return rows;
}

function mapWeekRow(w) {
  if (!w) return null;
  const tiebreakerGameId =
    w.tiebreaker_game_id != null && Number.isFinite(Number(w.tiebreaker_game_id))
      ? Number(w.tiebreaker_game_id)
      : null;
  return {
    id: w.id,
    week_number: w.week_number,
    season_year: w.season_year,
    start_date: w.start_date,
    end_date: w.end_date,
    is_completed: Boolean(w.is_completed),
    tiebreaker_game_id: tiebreakerGameId,
  };
}

function mapGameRow(r) {
  return {
    id: r.id,
    week_id: r.week_id,
    cfbd_game_id: r.cfbd_game_id != null ? r.cfbd_game_id : null,
    game_number: r.game_number,
    home_team_espn_id: r.home_team_espn_id,
    away_team_espn_id: r.away_team_espn_id,
    home_team_name: r.home_team_name,
    away_team_name: r.away_team_name,
    home_team_logo_url: r.home_team_logo_url,
    away_team_logo_url: r.away_team_logo_url,
    game_date: r.game_date,
    venue: r.venue != null ? r.venue : null,
    betting_line: r.betting_line,
    is_completed: Boolean(r.is_completed),
  };
}

const WEEK_SELECT_WITH_TB =
  "id, week_number, season_year, start_date, end_date, is_completed, tiebreaker_game_id";
const WEEK_SELECT_BASE =
  "id, week_number, season_year, start_date, end_date, is_completed";

async function selectWeekRow(makeQuery) {
  try {
    const withTb = await makeQuery(WEEK_SELECT_WITH_TB);
    dbError(withTb.error);
    return withTb.data;
  } catch (err) {
    if (err.code === "PGRST204" || /tiebreaker_game_id/i.test(String(err.message || ""))) {
      const base = await makeQuery(WEEK_SELECT_BASE);
      dbError(base.error);
      return base.data;
    }
    throw err;
  }
}

async function loadCurrentWeek() {
  const supabase = getSupabase();
  const { data: setting, error: settingErr } = await supabase
    .from("settings")
    .select("setting_value")
    .eq("setting_key", "current_week_id")
    .maybeSingle();
  dbError(settingErr);

  let weekId = null;
  if (setting && setting.setting_value != null && String(setting.setting_value).trim() !== "") {
    weekId = parseInt(String(setting.setting_value).trim(), 10);
  }

  let w = null;
  if (Number.isFinite(weekId) && weekId >= 1) {
    w = await selectWeekRow((cols) =>
      supabase.from("weeks").select(cols).eq("id", weekId).maybeSingle()
    );
  }

  if (!w) {
    w = await selectWeekRow((cols) =>
      supabase
        .from("weeks")
        .select(cols)
        .order("season_year", { ascending: false })
        .order("week_number", { ascending: false })
        .limit(1)
        .maybeSingle()
    );
  }

  return w ? mapWeekRow(w) : null;
}

/** Prior slate: same season week_number - 1, else last week of previous season. */
async function loadPreviousWeek(relativeTo = null) {
  const current = relativeTo || (await loadCurrentWeek());
  if (!current) return null;
  const weekNumber = Number(current.week_number ?? current.weekNumber);
  const seasonYear = Number(current.season_year ?? current.seasonYear);
  if (!Number.isFinite(weekNumber) || !Number.isFinite(seasonYear)) return null;

  const supabase = getSupabase();
  if (weekNumber > 1) {
    const data = await selectWeekRow((cols) =>
      supabase
        .from("weeks")
        .select(cols)
        .eq("season_year", seasonYear)
        .eq("week_number", weekNumber - 1)
        .maybeSingle()
    );
    return data ? mapWeekRow(data) : null;
  }

  const data = await selectWeekRow((cols) =>
    supabase
      .from("weeks")
      .select(cols)
      .eq("season_year", seasonYear - 1)
      .order("week_number", { ascending: false })
      .limit(1)
      .maybeSingle()
  );
  return data ? mapWeekRow(data) : null;
}

async function loadGamesByWeek(weekId) {
  const supabase = getSupabase();
  const { data: gameRows, error } = await supabase
    .from("games")
    .select(
      "id, week_id, cfbd_game_id, game_number, home_team_espn_id, away_team_espn_id, home_team_name, away_team_name, home_team_logo_url, away_team_logo_url, game_date, venue, betting_line, is_completed"
    )
    .eq("week_id", weekId)
    .order("game_number", { ascending: true });
  dbError(error);
  return (gameRows || []).map(mapGameRow);
}

/**
 * Tiebreaker config for a week: enabled when weeks.tiebreaker_game_id is set
 * and that game is still on the slate.
 */
async function loadWeekTiebreaker(weekId) {
  const supabase = getSupabase();
  let week;
  try {
    const { data, error } = await supabase
      .from("weeks")
      .select("id, week_number, season_year, tiebreaker_game_id")
      .eq("id", weekId)
      .maybeSingle();
    dbError(error);
    week = data;
  } catch (err) {
    if (err.code === "PGRST204" || /tiebreaker_game_id/i.test(String(err.message || ""))) {
      return { enabled: false, game: null, weekId: Number(weekId) || null };
    }
    throw err;
  }
  if (!week || week.tiebreaker_game_id == null) {
    return { enabled: false, game: null, weekId: Number(weekId) || null };
  }
  const gameId = Number(week.tiebreaker_game_id);
  const games = await loadGamesByWeek(weekId);
  const game = games.find((g) => Number(g.id) === gameId) || null;
  if (!game) {
    return { enabled: false, game: null, weekId: Number(week.id) };
  }
  return {
    enabled: true,
    weekId: Number(week.id),
    gameId,
    game,
  };
}

async function getUserWeekTiebreaker(userId, weekId) {
  const supabase = getSupabase();
  try {
    const { data, error } = await supabase
      .from("user_week_tiebreakers")
      .select(
        "id, user_id, week_id, game_id, predicted_away_score, predicted_home_score, submitted_at"
      )
      .eq("user_id", userId)
      .eq("week_id", weekId)
      .maybeSingle();
    dbError(error);
    if (!data) return null;
    return {
      weekId: data.week_id,
      gameId: data.game_id,
      predictedAwayScore: data.predicted_away_score,
      predictedHomeScore: data.predicted_home_score,
      submittedAt: data.submitted_at,
    };
  } catch (err) {
    if (err.code === "PGRST205" || /user_week_tiebreakers/i.test(String(err.message || ""))) {
      return null;
    }
    throw err;
  }
}

/**
 * Season-end ranking distances for a season year (null when no finalized TB game).
 * Returns Map<userId, distance>.
 */
async function loadSeasonTiebreakerDistances(seasonYear) {
  const year = Number(seasonYear);
  if (!Number.isFinite(year)) return new Map();
  const supabase = getSupabase();
  let weekRows;
  try {
    const { data, error } = await supabase
      .from("weeks")
      .select("id, week_number, tiebreaker_game_id")
      .eq("season_year", year)
      .not("tiebreaker_game_id", "is", null)
      .order("week_number", { ascending: false });
    dbError(error);
    weekRows = data || [];
  } catch (err) {
    if (err.code === "PGRST204" || /tiebreaker_game_id/i.test(String(err.message || ""))) {
      return new Map();
    }
    throw err;
  }
  if (!weekRows.length) return new Map();
  const week = weekRows[0];
  const gameId = Number(week.tiebreaker_game_id);
  const { data: result, error: resErr } = await supabase
    .from("game_results")
    .select("game_id, home_team_score, away_team_score")
    .eq("game_id", gameId)
    .maybeSingle();
  dbError(resErr);
  if (
    !result ||
    result.home_team_score == null ||
    result.away_team_score == null
  ) {
    return new Map();
  }
  const actualHome = Number(result.home_team_score);
  const actualAway = Number(result.away_team_score);
  if (![actualHome, actualAway].every(Number.isFinite)) return new Map();

  let predictions = [];
  try {
    predictions = await selectAllPages(() =>
      supabase
        .from("user_week_tiebreakers")
        .select("user_id, predicted_away_score, predicted_home_score")
        .eq("week_id", week.id)
        .eq("game_id", gameId)
    );
  } catch (err) {
    if (err.code === "PGRST205" || /user_week_tiebreakers/i.test(String(err.message || ""))) {
      return new Map();
    }
    throw err;
  }

  const distances = new Map();
  for (const row of predictions) {
    const dist = scoreDistance(
      row.predicted_away_score,
      row.predicted_home_score,
      actualAway,
      actualHome
    );
    if (dist == null) continue;
    distances.set(Number(row.user_id), dist);
  }
  return distances;
}

async function findSeasonTiebreakerWeek(seasonYear) {
  const year = Number(seasonYear);
  if (!Number.isFinite(year)) return null;
  const supabase = getSupabase();
  try {
    const { data, error } = await supabase
      .from("weeks")
      .select("id, week_number, season_year, tiebreaker_game_id")
      .eq("season_year", year)
      .not("tiebreaker_game_id", "is", null)
      .order("week_number", { ascending: false })
      .limit(1);
    dbError(error);
    return data && data[0] ? data[0] : null;
  } catch (err) {
    if (err.code === "PGRST204" || /tiebreaker_game_id/i.test(String(err.message || ""))) {
      return null;
    }
    throw err;
  }
}

/**
 * Everyone's score predictions for a week's tiebreaker game.
 * Predictions stay hidden until `reveal` is true (week locked, or admin).
 */
async function loadWeekTiebreakerBoard(weekId, { reveal = false } = {}) {
  const tb = await loadWeekTiebreaker(weekId);
  if (!tb.enabled || !tb.game) {
    return {
      enabled: false,
      revealed: false,
      weekId: Number(weekId) || null,
      game: null,
      actualAwayScore: null,
      actualHomeScore: null,
      predictions: [],
    };
  }

  const g = tb.game;
  const supabase = getSupabase();
  let actualAwayScore = null;
  let actualHomeScore = null;
  const { data: result, error: resErr } = await supabase
    .from("game_results")
    .select("home_team_score, away_team_score")
    .eq("game_id", tb.gameId)
    .maybeSingle();
  dbError(resErr);
  if (result) {
    if (result.away_team_score != null && Number.isFinite(Number(result.away_team_score))) {
      actualAwayScore = Number(result.away_team_score);
    }
    if (result.home_team_score != null && Number.isFinite(Number(result.home_team_score))) {
      actualHomeScore = Number(result.home_team_score);
    }
  }

  const board = {
    enabled: true,
    revealed: Boolean(reveal),
    weekId: tb.weekId,
    gameId: tb.gameId,
    gameNumber: Number(g.game_number),
    awayTeamName: g.away_team_name,
    homeTeamName: g.home_team_name,
    awayTeamLogoUrl: g.away_team_logo_url,
    homeTeamLogoUrl: g.home_team_logo_url,
    actualAwayScore,
    actualHomeScore,
    predictions: [],
  };

  if (!reveal) return board;

  let rows = [];
  try {
    rows = await selectAllPages(() =>
      supabase
        .from("user_week_tiebreakers")
        .select(
          "user_id, predicted_away_score, predicted_home_score, submitted_at, users ( username, display_name, avatar_url )"
        )
        .eq("week_id", tb.weekId)
        .eq("game_id", tb.gameId)
    );
  } catch (err) {
    if (err.code === "PGRST205" || /user_week_tiebreakers/i.test(String(err.message || ""))) {
      return board;
    }
    throw err;
  }

  board.predictions = rankTiebreakerPredictions(
    (rows || []).map((row) => {
      const user = row.users || {};
      const predictedAwayScore = Number(row.predicted_away_score);
      const predictedHomeScore = Number(row.predicted_home_score);
      const distance =
        actualAwayScore != null && actualHomeScore != null
          ? scoreDistance(
              predictedAwayScore,
              predictedHomeScore,
              actualAwayScore,
              actualHomeScore
            )
          : null;
      return {
        userId: Number(row.user_id),
        username: user.username || null,
        displayName: user.display_name != null ? user.display_name : user.username || null,
        avatarUrl: user.avatar_url ?? null,
        predictedAwayScore,
        predictedHomeScore,
        distance,
        submittedAt: row.submitted_at || null,
      };
    })
  );
  return board;
}

async function loadSeasonTiebreakerBoard(seasonYear, { reveal = false } = {}) {
  const week = await findSeasonTiebreakerWeek(seasonYear);
  if (!week) {
    return {
      enabled: false,
      revealed: false,
      weekId: null,
      seasonYear: Number(seasonYear) || null,
      game: null,
      actualAwayScore: null,
      actualHomeScore: null,
      predictions: [],
    };
  }
  const lock = reveal ? { picksLocked: true } : await getWeekPickLock(week.id);
  const board = await loadWeekTiebreakerBoard(week.id, {
    reveal: Boolean(reveal) || Boolean(lock.picksLocked),
  });
  board.seasonYear = Number(week.season_year);
  board.weekNumber = Number(week.week_number);
  return board;
}

async function findUserByUsernameOrEmail(usernameOrEmail) {
  const supabase = getSupabase();
  const { data: byUsername, error: userErr } = await supabase
    .from("users")
    .select(USER_COLS)
    .eq("username", usernameOrEmail)
    .maybeSingle();
  dbError(userErr);
  if (byUsername) return byUsername;

  const { data: byEmail, error: emailErr } = await supabase
    .from("users")
    .select(USER_COLS)
    .ilike("email", usernameOrEmail)
    .maybeSingle();
  dbError(emailErr);
  return byEmail || null;
}

async function findUserById(userId) {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("users")
    .select(USER_COLS)
    .eq("id", userId)
    .maybeSingle();
  dbError(error);
  return data || null;
}

async function findProfileByUserId(userId) {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("user_profiles")
    .select(
      "id, user_id, favorite_team_espn_id, favorite_conference, location, total_picks, correct_picks, accuracy, current_streak, best_streak, ranking, last_pick_date"
    )
    .eq("user_id", userId)
    .maybeSingle();
  dbError(error);
  return data || null;
}

async function logUserLogin(userId) {
  try {
    await getSupabase().from("user_activity").insert({
      user_id: userId,
      activity_type: "login",
      activity_data: { login_time: new Date().toISOString() },
    });
  } catch {
    /* optional */
  }
}

async function findUserSettings(userId) {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("user_settings")
    .select(
      "id, user_id, email_notifications, theme, notifications_enabled, ambient_audio_enabled"
    )
    .eq("user_id", userId)
    .maybeSingle();
  dbError(error);
  return data || null;
}

async function updateUserSettings(userId, patch = {}) {
  const supabase = getSupabase();
  const updates = {};
  if (patch.emailNotifications !== undefined) {
    updates.email_notifications = Boolean(patch.emailNotifications);
  }
  if (patch.notificationsEnabled !== undefined) {
    updates.notifications_enabled = Boolean(patch.notificationsEnabled);
  }
  if (patch.theme !== undefined && String(patch.theme).trim()) {
    updates.theme = String(patch.theme).trim();
  }
  if (patch.ambientAudioEnabled !== undefined) {
    updates.ambient_audio_enabled = Boolean(patch.ambientAudioEnabled);
  }
  if (!Object.keys(updates).length) {
    return findUserSettings(userId);
  }

  const { data, error } = await supabase
    .from("user_settings")
    .update(updates)
    .eq("user_id", userId)
    .select(
      "id, user_id, email_notifications, theme, notifications_enabled, ambient_audio_enabled"
    )
    .maybeSingle();
  dbError(error);
  return data || null;
}

async function registerUser({
  username,
  email,
  passwordHash,
  displayName,
  emailNotifications = false,
  avatarUrl = null,
}) {
  const supabase = getSupabase();
  const { data: existingU, error: uErr } = await supabase
    .from("users")
    .select("id")
    .eq("username", username)
    .maybeSingle();
  dbError(uErr);
  if (existingU) {
    const err = new Error("Username already exists");
    err.code = "USER_EXISTS";
    throw err;
  }
  const { data: existingE, error: eErr } = await supabase
    .from("users")
    .select("id")
    .eq("email", email)
    .maybeSingle();
  dbError(eErr);
  if (existingE) {
    const err = new Error("Email already exists");
    err.code = "EMAIL_EXISTS";
    throw err;
  }

  const insertRow = {
    username,
    email,
    password_hash: passwordHash,
    display_name: displayName,
    role: "user",
  };
  if (avatarUrl) insertRow.avatar_url = String(avatarUrl);

  const { data: created, error: insErr } = await supabase
    .from("users")
    .insert(insertRow)
    .select("id, username, email, display_name, avatar_url, bio, role, created_at")
    .single();
  dbError(insErr);

  await supabase.from("user_profiles").insert({
    user_id: created.id,
    total_picks: 0,
    correct_picks: 0,
    accuracy: 0,
  });
  await supabase.from("user_settings").insert({
    user_id: created.id,
    email_notifications: Boolean(emailNotifications),
    theme: "dark",
    notifications_enabled: true,
    ambient_audio_enabled: false,
  });
  return created;
}

async function updateUserAvatar(userId, avatarUrl) {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("users")
    .update({
      avatar_url: avatarUrl,
      updated_at: new Date().toISOString(),
    })
    .eq("id", userId)
    .select("id, username, email, display_name, avatar_url, bio, role, created_at")
    .single();
  dbError(error);
  return data || null;
}

async function updateUserPassword(userId, passwordHash) {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("users")
    .update({
      password_hash: passwordHash,
      updated_at: new Date().toISOString(),
    })
    .eq("id", userId)
    .select("id, username, email, display_name, avatar_url, bio, role, created_at")
    .single();
  dbError(error);
  return data || null;
}

async function updateUsername(userId, username) {
  const supabase = getSupabase();
  const next = String(username || "").trim();
  if (next.length < 3 || next.length > 50) {
    const err = new Error("Invalid username length");
    err.code = "INVALID_USERNAME";
    throw err;
  }
  if (!/^[a-zA-Z0-9_]+$/.test(next)) {
    const err = new Error("Username may only contain letters, numbers, and underscores");
    err.code = "INVALID_USERNAME";
    throw err;
  }

  const { data: existing, error: existErr } = await supabase
    .from("users")
    .select("id")
    .eq("username", next)
    .maybeSingle();
  dbError(existErr);
  if (existing && Number(existing.id) !== Number(userId)) {
    const err = new Error("Username already exists");
    err.code = "USER_EXISTS";
    throw err;
  }

  const current = await findUserById(userId);
  if (!current) return null;

  const updates = {
    username: next,
    updated_at: new Date().toISOString(),
  };
  // Keep display name in sync when it still matched the old username
  const oldDisplay = current.display_name != null ? String(current.display_name) : "";
  if (!oldDisplay || oldDisplay === current.username) {
    updates.display_name = next;
  }

  const { data, error } = await supabase
    .from("users")
    .update(updates)
    .eq("id", userId)
    .select("id, username, email, display_name, avatar_url, bio, role, created_at")
    .single();
  dbError(error);
  return data || null;
}

async function createPasswordResetToken(userId, tokenHash, expiresAt) {
  const supabase = getSupabase();
  // Invalidate unused tokens for this user
  await supabase
    .from("password_reset_tokens")
    .update({ used_at: new Date().toISOString() })
    .eq("user_id", userId)
    .is("used_at", null);

  const { data, error } = await supabase
    .from("password_reset_tokens")
    .insert({
      user_id: userId,
      token_hash: tokenHash,
      expires_at: expiresAt.toISOString(),
    })
    .select("id, user_id, expires_at")
    .single();
  dbError(error);
  return data || null;
}

async function findValidPasswordResetToken(tokenHash) {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("password_reset_tokens")
    .select("id, user_id, token_hash, expires_at, used_at")
    .eq("token_hash", tokenHash)
    .is("used_at", null)
    .maybeSingle();
  dbError(error);
  if (!data) return null;
  const exp = new Date(data.expires_at).getTime();
  if (!Number.isFinite(exp) || exp < Date.now()) return null;
  return data;
}

async function markPasswordResetTokenUsed(tokenId) {
  const supabase = getSupabase();
  const { error } = await supabase
    .from("password_reset_tokens")
    .update({ used_at: new Date().toISOString() })
    .eq("id", tokenId);
  dbError(error);
}

async function listUsersForPickReminders(weekId) {
  const supabase = getSupabase();
  const toId = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  };

  const { data: settingsRows, error: settingsErr } = await supabase
    .from("user_settings")
    .select("user_id")
    .eq("email_notifications", true);
  dbError(settingsErr);
  const userIds = [
    ...new Set((settingsRows || []).map((r) => toId(r.user_id)).filter(Boolean)),
  ];
  if (!userIds.length) return [];

  // Anyone with user_picks for this week has already submitted — never remind them.
  // Normalize ids to numbers: Supabase may return bigint as string, and Set
  // equality is strict (5 !== "5").
  const { data: pickRows, error: picksErr } = await supabase
    .from("user_picks")
    .select("user_id")
    .eq("week_id", weekId)
    .in("user_id", userIds);
  dbError(picksErr);
  const submitted = new Set((pickRows || []).map((r) => toId(r.user_id)).filter(Boolean));

  const { data: logRows, error: logErr } = await supabase
    .from("pick_reminder_log")
    .select("user_id")
    .eq("week_id", weekId)
    .in("user_id", userIds);
  dbError(logErr);
  const reminded = new Set((logRows || []).map((r) => toId(r.user_id)).filter(Boolean));

  const needIds = userIds.filter((id) => !submitted.has(id) && !reminded.has(id));
  if (!needIds.length) return [];

  const { data: users, error: usersErr } = await supabase
    .from("users")
    .select("id, email, username, display_name")
    .in("id", needIds);
  dbError(usersErr);
  return (users || []).map((u) => ({
    ...u,
    id: toId(u.id) ?? u.id,
  }));
}

async function recordPickReminderSent(userId, weekId) {
  const supabase = getSupabase();
  const { error } = await supabase.from("pick_reminder_log").insert({
    user_id: userId,
    week_id: weekId,
  });
  if (error && error.code !== "23505") dbError(error);
}

function getEffectiveWeekLockTime(games, now = new Date()) {
  const lock = weekLockFromGames(games, now);
  return lock.locksAt || null;
}

async function getWeekEffectiveLockTime(weekId) {
  const games = await loadGamesByWeek(weekId);
  return getEffectiveWeekLockTime(games);
}

async function getUserWeekSubmission(userId, weekId, options = {}) {
  const supabase = getSupabase();
  const { count, error } = await supabase
    .from("user_picks")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("week_id", weekId);
  dbError(error);
  const pickCount = count || 0;
  let lastSubmitted = null;
  if (pickCount > 0) {
    const { data, error: latestErr } = await supabase
      .from("user_picks")
      .select("submitted_at")
      .eq("user_id", userId)
      .eq("week_id", weekId)
      .order("submitted_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    dbError(latestErr);
    lastSubmitted = data && data.submitted_at ? data.submitted_at : null;
  }
  const lock = options.lock || (await getWeekPickLock(weekId));
  return {
    hasSubmitted: pickCount > 0,
    pickCount,
    lastSubmitted,
    picksLocked: lock.picksLocked,
    locksAt: lock.locksAt,
    // Submitted boards stay editable after the Saturday cutoff; the lock only
    // blocks first-time submissions.
    canEdit: pickCount > 0,
  };
}

async function getUserPicksForWeek(userId, weekId) {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("user_picks")
    .select(
      "id, game_id, week_id, picked_team_espn_id, picked_team_name, is_correct, is_tie, submitted_at, games ( game_number, home_team_name, away_team_name, home_team_espn_id, away_team_espn_id )"
    )
    .eq("user_id", userId)
    .eq("week_id", weekId);
  dbError(error);
  return (data || [])
    .map((row) => {
      const g = row.games || {};
      return {
        id: row.id,
        gameId: row.game_id,
        weekId: row.week_id,
        gameNumber: g.game_number,
        pickedTeamEspnId: row.picked_team_espn_id,
        pickedTeamName: row.picked_team_name,
        isCorrect: row.is_correct,
        isTie: Boolean(row.is_tie),
        submittedAt: row.submitted_at,
        homeTeamName: g.home_team_name,
        awayTeamName: g.away_team_name,
        homeTeamEspnId: g.home_team_espn_id,
        awayTeamEspnId: g.away_team_espn_id,
      };
    })
    .sort((a, b) => (a.gameNumber || 0) - (b.gameNumber || 0));
}

function alreadySubmittedError() {
  const err = new Error("You have already submitted picks for this week.");
  err.code = "ALREADY_SUBMITTED";
  return err;
}

function picksLockedError(locksAt) {
  const err = new Error(
    locksAt
      ? `Picks are locked as of ${locksAt}.`
      : "Picks are locked for this week."
  );
  err.code = "PICKS_LOCKED";
  err.locksAt = locksAt || null;
  return err;
}

/** Picks close at 1:00 PM America/Chicago on the slate's Saturday. */
const PICKS_LOCK_TZ = "America/Chicago";
const PICKS_LOCK_HOUR = 13;

const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function centralParts(date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: PICKS_LOCK_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  }).formatToParts(date);
  const map = {};
  for (const part of parts) map[part.type] = part.value;
  let hour = Number(map.hour);
  if (hour === 24) hour = 0;
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour,
    minute: Number(map.minute),
    weekday: map.weekday,
  };
}

/** Wall-clock time in America/Chicago, as a UTC Date. Handles CST and CDT. */
function centralTimeToUtc(year, month, day, hour, minute) {
  let utc = Date.UTC(year, month - 1, day, hour, minute, 0);
  for (let i = 0; i < 3; i += 1) {
    const got = centralParts(new Date(utc));
    const gotUtc = Date.UTC(got.year, got.month - 1, got.day, got.hour, got.minute, 0);
    const want = Date.UTC(year, month - 1, day, hour, minute, 0);
    const delta = want - gotUtc;
    if (delta === 0) break;
    utc += delta;
  }
  return new Date(utc);
}

function shiftYmd(year, month, day, days) {
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

function gameKickoffMs(game) {
  const raw = game?.game_date || game?.gameDate || game?.start_date || game?.startDate;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Saturday of the slate. Thursday and Friday kickoffs still lock on the
 * coming Saturday; a Sunday game locks on the Saturday just before it.
 */
function slateSaturdayYmd(games) {
  const kickoffs = (games || []).map(gameKickoffMs).filter((ms) => ms != null);
  if (!kickoffs.length) return null;
  const parts = centralParts(new Date(Math.min(...kickoffs)));
  const idx = WEEKDAY_INDEX[parts.weekday];
  if (idx == null) return null;
  if (idx === 6) return { year: parts.year, month: parts.month, day: parts.day };
  if (idx === 4 || idx === 5) return shiftYmd(parts.year, parts.month, parts.day, 6 - idx);
  const daysBack = (idx - 6 + 7) % 7;
  return shiftYmd(parts.year, parts.month, parts.day, -daysBack);
}

/**
 * Lock at 1:00 PM Central on the slate Saturday — two hours after the usual
 * 11:00 AM first kickoff. A week with no kickoff times stays open.
 */
function weekLockFromGames(games, now = new Date()) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const ymd = slateSaturdayYmd(games);
  if (!ymd) return { picksLocked: false, locksAt: null };
  const locksAtDate = centralTimeToUtc(ymd.year, ymd.month, ymd.day, PICKS_LOCK_HOUR, 0);
  return {
    picksLocked: nowDate.getTime() >= locksAtDate.getTime(),
    locksAt: locksAtDate.toISOString(),
  };
}

async function getWeekPickLock(weekId) {
  const games = await loadGamesByWeek(weekId);
  return weekLockFromGames(games);
}

async function submitUserPicks({ userId, weekId, picks, tiebreaker = null }) {
  const games = await loadGamesByWeek(weekId);
  if (!games.length) {
    const err = new Error("No games found for this week");
    err.code = "NO_GAMES";
    throw err;
  }

  const lock = weekLockFromGames(games);
  const existing = await getUserWeekSubmission(userId, weekId, { lock });
  // New submissions close at Saturday 1 PM Central. Edits stay open afterward.
  if (lock.picksLocked && !existing.hasSubmitted) {
    throw picksLockedError(lock.locksAt);
  }

  const byId = new Map(games.map((g) => [Number(g.id), g]));
  const byNumber = new Map(games.map((g) => [Number(g.game_number), g]));
  const usedGameIds = new Set();
  const rows = [];

  for (const pick of picks || []) {
    const gameId = Number(pick.gameId ?? pick.game_id);
    const gameNumber = Number(pick.gameNumber ?? pick.game_number);
    const pickedEspnId = Number(pick.pickedTeamEspnId ?? pick.picked_team_espn_id);
    const game =
      (Number.isFinite(gameId) && byId.get(gameId)) ||
      (Number.isFinite(gameNumber) && byNumber.get(gameNumber)) ||
      null;
    if (!game || usedGameIds.has(Number(game.id))) continue;

    const homeId = Number(game.home_team_espn_id);
    const awayId = Number(game.away_team_espn_id);
    let pickedTeamName = null;
    if (pickedEspnId === homeId) pickedTeamName = game.home_team_name;
    else if (pickedEspnId === awayId) pickedTeamName = game.away_team_name;
    else continue;

    usedGameIds.add(Number(game.id));
    rows.push({
      user_id: userId,
      game_id: game.id,
      week_id: weekId,
      picked_team_espn_id: pickedEspnId,
      picked_team_name: pickedTeamName,
      submitted_at: new Date().toISOString(),
    });
  }

  if (rows.length !== games.length) {
    const err = new Error("Submit a pick for every game this week");
    err.code = "INCOMPLETE_PICKS";
    throw err;
  }

  const tbConfig = await loadWeekTiebreaker(weekId);
  let tiebreakerScores = null;
  if (tbConfig.enabled) {
    tiebreakerScores = parseTiebreakerScores(tiebreaker);
    if (!tiebreakerScores) {
      const err = new Error(
        "Enter a predicted final score for both teams on the tiebreaker game"
      );
      err.code = "MISSING_TIEBREAKER";
      throw err;
    }
  }

  const supabase = getSupabase();
  const { error } = await supabase.from("user_picks").upsert(rows, {
    onConflict: "user_id,game_id",
  });
  dbError(error);

  if (tbConfig.enabled && tiebreakerScores) {
    const { error: tbErr } = await supabase.from("user_week_tiebreakers").upsert(
      {
        user_id: userId,
        week_id: weekId,
        game_id: tbConfig.gameId,
        predicted_away_score: tiebreakerScores.predictedAwayScore,
        predicted_home_score: tiebreakerScores.predictedHomeScore,
        submitted_at: new Date().toISOString(),
      },
      { onConflict: "user_id,week_id" }
    );
    dbError(tbErr);
  }

  await supabase.from("weekly_user_stats").upsert(
    {
      user_id: userId,
      week_id: weekId,
      total_picks: rows.length,
      correct_picks: 0,
      incorrect_picks: 0,
      accuracy: 0,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id,week_id" }
  );

  try {
    await supabase.from("user_activity").insert({
      user_id: userId,
      activity_type: existing.hasSubmitted ? "picks_updated" : "picks_submitted",
      activity_data: {
        week_id: weekId,
        pick_count: rows.length,
        tiebreaker: Boolean(tbConfig.enabled),
      },
    });
  } catch {
    /* optional */
  }

  return {
    saved: rows.length,
    updated: Boolean(existing.hasSubmitted),
    locksAt: lock.locksAt,
    tiebreakerSaved: Boolean(tbConfig.enabled && tiebreakerScores),
  };
}

function emptyPickBucket() {
  return {
    totalPicks: 0,
    gradedPicks: 0,
    correctPicks: 0,
    incorrectPicks: 0,
    tiedPicks: 0,
    pendingPicks: 0,
    accuracy: 0,
    currentStreak: 0,
    bestStreak: 0,
    worstStreak: 0,
    recentForm: [],
    _gradedChrono: [],
  };
}

function finalizeBucket(bucket) {
  const decided = (Number(bucket.correctPicks) || 0) + (Number(bucket.incorrectPicks) || 0);
  const correct = Number(bucket.correctPicks) || 0;
  // Ties are pushes — accuracy is wins / (wins + losses).
  bucket.accuracy = decided > 0 ? Math.round((correct / decided) * 10000) / 100 : 0;
  bucket.gradedPicks =
    (Number(bucket.correctPicks) || 0) +
    (Number(bucket.incorrectPicks) || 0) +
    (Number(bucket.tiedPicks) || 0);

  const chrono = Array.isArray(bucket._gradedChrono) ? bucket._gradedChrono : [];
  chrono.sort((a, b) => {
    if (a.seasonYear !== b.seasonYear) return (a.seasonYear || 0) - (b.seasonYear || 0);
    if (a.weekNumber !== b.weekNumber) return (a.weekNumber || 0) - (b.weekNumber || 0);
    if (a.gameNumber !== b.gameNumber) return (a.gameNumber || 0) - (b.gameNumber || 0);
    return (a.submittedAt || 0) - (b.submittedAt || 0);
  });

  let best = 0;
  let worst = 0;
  let run = 0;
  for (const pick of chrono) {
    if (pick.outcome === "tie") continue; // ties neither extend nor break streaks
    if (pick.correct) {
      run = run > 0 ? run + 1 : 1;
      if (run > best) best = run;
    } else {
      run = run < 0 ? run - 1 : -1;
      if (run < worst) worst = run;
    }
  }

  let current = 0;
  const streakChrono = chrono.filter((p) => p.outcome !== "tie");
  if (streakChrono.length) {
    const last = streakChrono[streakChrono.length - 1].correct;
    current = last ? 1 : -1;
    for (let i = streakChrono.length - 2; i >= 0; i -= 1) {
      if (streakChrono[i].correct !== last) break;
      current += last ? 1 : -1;
    }
  }

  bucket.currentStreak = current;
  bucket.bestStreak = best;
  bucket.worstStreak = Math.abs(worst);
  bucket.recentForm = chrono.slice(-5).map((p) => {
    if (p.outcome === "tie") return "T";
    return p.correct ? "W" : "L";
  });
  delete bucket._gradedChrono;
  return bucket;
}

function addPickToBucket(bucket, isCorrect, meta = null, isTie = false) {
  bucket.totalPicks += 1;
  if (isTie) {
    bucket.tiedPicks += 1;
    if (meta) {
      bucket._gradedChrono.push({ ...meta, correct: null, outcome: "tie" });
    }
    return;
  }
  if (isCorrect === true) {
    bucket.correctPicks += 1;
    if (meta) {
      bucket._gradedChrono.push({ ...meta, correct: true, outcome: "win" });
    }
  } else if (isCorrect === false) {
    bucket.incorrectPicks += 1;
    if (meta) {
      bucket._gradedChrono.push({ ...meta, correct: false, outcome: "loss" });
    }
  } else {
    bucket.pendingPicks += 1;
  }
}

function rankRows(rows, { useTiebreaker = false } = {}) {
  const sorted = [...rows].sort((a, b) => {
    if (b.correctPicks !== a.correctPicks) return b.correctPicks - a.correctPicks;
    if (b.accuracy !== a.accuracy) return b.accuracy - a.accuracy;
    if (b.gradedPicks !== a.gradedPicks) return b.gradedPicks - a.gradedPicks;
    if (b.totalPicks !== a.totalPicks) return b.totalPicks - a.totalPicks;
    if (useTiebreaker) {
      const tb = compareTiebreakerDistance(a, b);
      if (tb !== 0) return tb;
    }
    const an = String(a.displayName || a.username || "").toLowerCase();
    const bn = String(b.displayName || b.username || "").toLowerCase();
    return an.localeCompare(bn);
  });
  return sorted.map((row, i) => ({ ...row, rank: i + 1 }));
}

async function listPublicUsers() {
  const supabase = getSupabase();
  const rows = await selectAllPages(() =>
    supabase
      .from("users")
      .select("id, username, display_name, avatar_url, bio, created_at")
      .order("id", { ascending: true })
  );
  return rows.map((u) => ({
    id: u.id,
    username: u.username,
    displayName: u.display_name != null ? u.display_name : u.username,
    avatarUrl: u.avatar_url ?? null,
    bio: u.bio ?? null,
    createdAt: u.created_at,
  }));
}

async function listSeasonYears() {
  const supabase = getSupabase();
  const [weekRows, histRows] = await Promise.all([
    selectAllPages(() =>
      supabase.from("weeks").select("season_year").order("season_year", { ascending: false })
    ),
    selectAllPages(() =>
      supabase
        .from("historical_season_records")
        .select("season_year")
        .order("season_year", { ascending: false })
    ).catch(() => []),
  ]);
  const years = [
    ...new Set(
      [...weekRows, ...histRows]
        .map((r) => Number(r.season_year))
        .filter(Number.isFinite)
    ),
  ];
  years.sort((a, b) => b - a);
  return years;
}

async function loadHistoricalSeasonRecords({ userId = null, seasonYear = null } = {}) {
  const supabase = getSupabase();
  try {
    return await selectAllPages(() => {
      let query = supabase
        .from("historical_season_records")
        .select("user_id, season_year, correct_picks, incorrect_picks, tied_picks, notes");
      if (userId != null && Number.isFinite(Number(userId))) {
        query = query.eq("user_id", Number(userId));
      }
      if (seasonYear != null && Number.isFinite(Number(seasonYear))) {
        query = query.eq("season_year", Number(seasonYear));
      }
      return query;
    });
  } catch {
    return [];
  }
}

/** Add aggregate W-L (no pick chronology / streaks) from a historical season row. */
function applyHistoricalCounts(bucket, row) {
  if (!bucket || !row) return;
  const wins = Math.max(0, Number(row.correct_picks ?? row.correctPicks) || 0);
  const losses = Math.max(0, Number(row.incorrect_picks ?? row.incorrectPicks) || 0);
  const ties = Math.max(0, Number(row.tied_picks ?? row.tiedPicks) || 0);
  bucket.correctPicks += wins;
  bucket.incorrectPicks += losses;
  bucket.tiedPicks += ties;
  bucket.totalPicks += wins + losses + ties;
}

async function resolveLeaderboardSeasonYear(requestedYear) {
  const years = await listSeasonYears();
  if (requestedYear != null && Number.isFinite(Number(requestedYear))) {
    const y = Number(requestedYear);
    if (years.includes(y) || years.length === 0) return y;
  }
  const current = await loadCurrentWeek();
  if (current && current.season_year != null) return Number(current.season_year);
  return years[0] ?? new Date().getFullYear();
}

/**
 * scope: 'all' | 'season' | 'year' | 'week'
 * year: used for season/year scopes
 * weekId: used for week scope
 * userIds: optional whitelist (private leagues)
 */
async function getLeaderboard({
  scope = "all",
  year = null,
  weekId = null,
  userIds = null,
} = {}) {
  const supabase = getSupabase();
  const users = await listPublicUsers();
  const seasons = await listSeasonYears();
  const currentWeek = await loadCurrentWeek();
  const currentSeasonYear =
    currentWeek && currentWeek.season_year != null
      ? Number(currentWeek.season_year)
      : seasons[0] ?? new Date().getFullYear();

  const memberFilter =
    Array.isArray(userIds) && userIds.length
      ? new Set(userIds.map((id) => Number(id)).filter((n) => Number.isFinite(n) && n > 0))
      : null;

  let filterYear = null;
  let filterWeekId = null;
  let scopeLabel = "All Time";
  if (scope === "season") {
    filterYear = currentSeasonYear;
    scopeLabel = `This Season (${filterYear})`;
  } else if (scope === "year") {
    filterYear = await resolveLeaderboardSeasonYear(year);
    scopeLabel = `${filterYear} Season`;
  } else if (scope === "week") {
    const resolvedWeekId =
      weekId != null && Number.isFinite(Number(weekId))
        ? Number(weekId)
        : currentWeek?.id != null
          ? Number(currentWeek.id)
          : null;
    if (resolvedWeekId) {
      filterWeekId = resolvedWeekId;
      const { data: weekRow, error: weekErr } = await supabase
        .from("weeks")
        .select("week_number, season_year")
        .eq("id", resolvedWeekId)
        .maybeSingle();
      dbError(weekErr);
      if (weekRow) {
        scopeLabel = weekScopeLabel(weekRow.week_number, weekRow.season_year);
        filterYear = Number(weekRow.season_year);
      } else {
        scopeLabel = "This Week";
      }
    } else {
      scopeLabel = "This Week";
    }
  }

  const picks = await selectAllPages(() =>
    supabase
      .from("user_picks")
      .select(
        "user_id, is_correct, is_tie, week_id, submitted_at, weeks ( season_year, week_number ), games ( game_number )"
      )
  );

  const byUser = new Map();
  for (const u of users) {
    const uid = Number(u.id);
    if (memberFilter && !memberFilter.has(uid)) continue;
    byUser.set(uid, {
      userId: uid,
      username: u.username,
      displayName: u.displayName,
      avatarUrl: u.avatarUrl,
      ...emptyPickBucket(),
    });
  }

  for (const pick of picks) {
    const uid = Number(pick.user_id);
    if (!byUser.has(uid)) continue;
    const seasonYear = pick.weeks?.season_year != null ? Number(pick.weeks.season_year) : null;
    const pickWeekId = pick.week_id != null ? Number(pick.week_id) : null;
    if (filterYear != null && seasonYear !== filterYear) continue;
    if (filterWeekId != null && pickWeekId !== filterWeekId) continue;
    addPickToBucket(
      byUser.get(uid),
      pick.is_correct,
      {
        seasonYear,
        weekNumber: pick.weeks?.week_number != null ? Number(pick.weeks.week_number) : 0,
        gameNumber: pick.games?.game_number != null ? Number(pick.games.game_number) : 0,
        submittedAt: pick.submitted_at ? new Date(pick.submitted_at).getTime() : 0,
      },
      Boolean(pick.is_tie)
    );
  }

  // Fold prior-season aggregates (no individual picks) into all / season / year boards.
  if (filterWeekId == null) {
    const hist = await loadHistoricalSeasonRecords(
      filterYear != null ? { seasonYear: filterYear } : {}
    );
    for (const row of hist) {
      const uid = Number(row.user_id);
      if (!byUser.has(uid)) continue;
      const seasonYear = Number(row.season_year);
      if (filterYear != null && seasonYear !== filterYear) continue;
      applyHistoricalCounts(byUser.get(uid), row);
    }
  }

  // Season / year boards: break W-L ties with designated week score prediction.
  const useSeasonTiebreaker =
    filterWeekId == null && (scope === "season" || scope === "year") && filterYear != null;
  let tiebreakerDistances = new Map();
  if (useSeasonTiebreaker) {
    tiebreakerDistances = await loadSeasonTiebreakerDistances(filterYear);
  }

  const entries = rankRows(
    [...byUser.values()].map((row) => {
      const finalized = finalizeBucket(row);
      if (useSeasonTiebreaker) {
        const dist = tiebreakerDistances.get(Number(row.userId));
        finalized.tiebreakerDistance =
          dist != null && Number.isFinite(dist) ? dist : null;
      }
      return finalized;
    }),
    { useTiebreaker: useSeasonTiebreaker && tiebreakerDistances.size > 0 }
  ).filter((e) => !memberFilter || e.totalPicks > 0);

  const withStreaks = entries.filter((e) => e.gradedPicks > 0);
  const hottest = [...withStreaks]
    .filter((e) => e.currentStreak >= 3)
    .sort((a, b) => b.currentStreak - a.currentStreak || b.accuracy - a.accuracy)
    .slice(0, 5)
    .map((e) => ({
      userId: e.userId,
      username: e.username,
      displayName: e.displayName,
      avatarUrl: e.avatarUrl,
      rank: e.rank,
      currentStreak: e.currentStreak,
      accuracy: e.accuracy,
    }));
  const coldest = [...withStreaks]
    .filter((e) => e.currentStreak <= -3)
    .sort((a, b) => a.currentStreak - b.currentStreak || a.accuracy - b.accuracy)
    .slice(0, 5)
    .map((e) => ({
      userId: e.userId,
      username: e.username,
      displayName: e.displayName,
      avatarUrl: e.avatarUrl,
      rank: e.rank,
      currentStreak: e.currentStreak,
      accuracy: e.accuracy,
    }));

  let tiebreakerBoard = null;
  if (useSeasonTiebreaker) {
    tiebreakerBoard = await loadSeasonTiebreakerBoard(filterYear);
    if (tiebreakerBoard && tiebreakerBoard.revealed && Array.isArray(tiebreakerBoard.predictions)) {
      const byUser = new Map(
        tiebreakerBoard.predictions.map((p) => [Number(p.userId), p])
      );
      for (const entry of entries) {
        const pred = byUser.get(Number(entry.userId));
        if (!pred) continue;
        entry.tiebreakerAwayScore = pred.predictedAwayScore;
        entry.tiebreakerHomeScore = pred.predictedHomeScore;
        if (pred.distance != null) entry.tiebreakerDistance = pred.distance;
      }
    }
  }

  return {
    scope,
    scopeLabel,
    year: filterYear,
    weekId: filterWeekId,
    currentSeasonYear,
    availableYears: seasons.length ? seasons : [currentSeasonYear],
    entries,
    highlights: { hottest, coldest },
    tiebreaker: tiebreakerBoard,
    viewerHint:
      "Ranked by correct picks, then accuracy. Season ties use the closest tiebreaker score once that game is final. 🔥 Hot and ❄️ cold streaks shown from graded games.",
  };
}

async function findUserByUsername(username) {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("users")
    .select("id, username, display_name, avatar_url, bio, created_at")
    .eq("username", String(username || "").trim())
    .maybeSingle();
  dbError(error);
  return data || null;
}

async function getPublicUserProfile({ userId = null, username = null } = {}) {
  let user = null;
  if (userId != null && String(userId).trim() !== "") {
    const row = await findUserById(userId);
    if (row) {
      user = {
        id: row.id,
        username: row.username,
        display_name: row.display_name,
        avatar_url: row.avatar_url,
        bio: row.bio,
        created_at: row.created_at,
      };
    }
  } else if (username) {
    user = await findUserByUsername(username);
  }
  if (!user) return null;

  const supabase = getSupabase();
  const profile = await findProfileByUserId(user.id);
  const picks = await selectAllPages(() =>
    supabase
      .from("user_picks")
      .select(
        "id, game_id, week_id, picked_team_espn_id, picked_team_name, is_correct, is_tie, submitted_at, weeks ( id, week_number, season_year ), games ( game_number, home_team_name, away_team_name, home_team_espn_id, away_team_espn_id, betting_line, is_completed )"
      )
      .eq("user_id", user.id)
      .order("submitted_at", { ascending: false })
  );

  const allTime = emptyPickBucket();
  const bySeason = new Map();
  const byWeek = new Map();

  for (const pick of picks) {
    const seasonYear = pick.weeks?.season_year != null ? Number(pick.weeks.season_year) : null;
    const weekNumber = pick.weeks?.week_number != null ? Number(pick.weeks.week_number) : null;
    const weekId = pick.week_id != null ? Number(pick.week_id) : null;
    const pickMeta = {
      seasonYear,
      weekNumber: weekNumber || 0,
      gameNumber: pick.games?.game_number != null ? Number(pick.games.game_number) : 0,
      submittedAt: pick.submitted_at ? new Date(pick.submitted_at).getTime() : 0,
    };

    addPickToBucket(allTime, pick.is_correct, pickMeta, Boolean(pick.is_tie));

    if (seasonYear != null) {
      if (!bySeason.has(seasonYear)) bySeason.set(seasonYear, emptyPickBucket());
      addPickToBucket(bySeason.get(seasonYear), pick.is_correct, pickMeta, Boolean(pick.is_tie));
    }

    if (weekId != null) {
      if (!byWeek.has(weekId)) {
        byWeek.set(weekId, {
          weekId,
          weekNumber,
          seasonYear,
          submittedAt: pick.submitted_at,
          picks: [],
          ...emptyPickBucket(),
        });
      }
      const weekBucket = byWeek.get(weekId);
      addPickToBucket(weekBucket, pick.is_correct, pickMeta, Boolean(pick.is_tie));
      if (
        pick.submitted_at &&
        (!weekBucket.submittedAt ||
          new Date(pick.submitted_at) > new Date(weekBucket.submittedAt))
      ) {
        weekBucket.submittedAt = pick.submitted_at;
      }
      const lineRaw = pick.games?.betting_line;
      const bettingLine =
        lineRaw != null && lineRaw !== "" && Number.isFinite(Number(lineRaw))
          ? Number(lineRaw)
          : null;
      weekBucket.picks.push({
        gameNumber: pick.games?.game_number ?? null,
        pickedTeamName: pick.picked_team_name,
        pickedTeamEspnId: pick.picked_team_espn_id,
        homeTeamName: pick.games?.home_team_name ?? null,
        awayTeamName: pick.games?.away_team_name ?? null,
        homeTeamEspnId: pick.games?.home_team_espn_id ?? null,
        awayTeamEspnId: pick.games?.away_team_espn_id ?? null,
        bettingLine,
        isCorrect: pick.is_correct,
        isTie: Boolean(pick.is_tie),
        isCompleted: Boolean(pick.games?.is_completed),
      });
    }
  }

  const historical = await loadHistoricalSeasonRecords({ userId: user.id });
  for (const row of historical) {
    const seasonYear = Number(row.season_year);
    applyHistoricalCounts(allTime, row);
    if (Number.isFinite(seasonYear)) {
      if (!bySeason.has(seasonYear)) bySeason.set(seasonYear, emptyPickBucket());
      applyHistoricalCounts(bySeason.get(seasonYear), row);
    }
  }

  finalizeBucket(allTime);
  const seasons = [...bySeason.entries()]
    .map(([seasonYear, bucket]) => ({
      seasonYear,
      ...finalizeBucket(bucket),
    }))
    .sort((a, b) => b.seasonYear - a.seasonYear);

  const weeks = [...byWeek.values()]
    .map((w) => {
      finalizeBucket(w);
      w.picks.sort((a, b) => (a.gameNumber || 0) - (b.gameNumber || 0));
      return w;
    })
    .sort((a, b) => {
      if (b.seasonYear !== a.seasonYear) return (b.seasonYear || 0) - (a.seasonYear || 0);
      return (b.weekNumber || 0) - (a.weekNumber || 0);
    });

  const currentWeek = await loadCurrentWeek();
  const currentSeasonYear =
    currentWeek && currentWeek.season_year != null
      ? Number(currentWeek.season_year)
      : seasons[0]?.seasonYear ?? new Date().getFullYear();
  const thisSeason =
    seasons.find((s) => s.seasonYear === currentSeasonYear) || {
      seasonYear: currentSeasonYear,
      ...emptyPickBucket(),
    };

  return {
    user: {
      id: user.id,
      username: user.username,
      displayName: user.display_name != null ? user.display_name : user.username,
      avatarUrl: user.avatar_url ?? null,
      bio: user.bio ?? null,
      memberSince: user.created_at,
    },
    profile: profile
      ? {
          favoriteTeamEspnId: profile.favorite_team_espn_id,
          favoriteConference: profile.favorite_conference,
          location: profile.location,
          currentStreak: profile.current_streak,
          bestStreak: profile.best_streak,
        }
      : null,
    stats: {
      allTime,
      thisSeason,
      bySeason: seasons,
    },
    weeks,
  };
}

module.exports = {
  getSupabase,
  getPool: getSupabase,
  hasSupabase,
  dbError,
  selectAllPages,
  getSupabaseConfig,
  loadCurrentWeek,
  loadPreviousWeek,
  loadGamesByWeek,
  loadWeekTiebreaker,
  getUserWeekTiebreaker,
  loadSeasonTiebreakerDistances,
  loadWeekTiebreakerBoard,
  loadSeasonTiebreakerBoard,
  findSeasonTiebreakerWeek,
  findUserByUsernameOrEmail,
  findUserById,
  findUserByUsername,
  findProfileByUserId,
  findUserSettings,
  updateUserSettings,
  logUserLogin,
  registerUser,
  updateUserAvatar,
  updateUserPassword,
  updateUsername,
  createPasswordResetToken,
  findValidPasswordResetToken,
  markPasswordResetTokenUsed,
  listUsersForPickReminders,
  recordPickReminderSent,
  getEffectiveWeekLockTime,
  getWeekEffectiveLockTime,
  getUserWeekSubmission,
  getUserPicksForWeek,
  getWeekPickLock,
  weekLockFromGames,
  submitUserPicks,
  getLeaderboard,
  getPublicUserProfile,
  listSeasonYears,
  listPublicUsers,
  loadHistoricalSeasonRecords,
  applyHistoricalCounts,
  emptyPickBucket,
  finalizeBucket,
  addPickToBucket,
  rankRows,
};
