/** Weeks 16+ are postseason slates (bowls / playoff), not regular-season weeks. */
const POSTSEASON_WEEK_MIN = 16;
const POSTSEASON_WEEK_MAX = 20;

function isPostseasonWeekNumber(weekNumber) {
  const n = Number(weekNumber);
  return Number.isFinite(n) && n >= POSTSEASON_WEEK_MIN && n <= POSTSEASON_WEEK_MAX;
}

function postseasonRound(weekNumber) {
  if (!isPostseasonWeekNumber(weekNumber)) return null;
  return Number(weekNumber) - POSTSEASON_WEEK_MIN + 1;
}

function weekDisplayLabel(weekNumber) {
  const n = Number(weekNumber);
  if (!Number.isFinite(n) || n < 1) return "This Week";
  if (!isPostseasonWeekNumber(n)) return `Week ${n}`;
  const round = postseasonRound(n);
  return round <= 1 ? "Postseason" : `Postseason ${round}`;
}

function weekScopeLabel(weekNumber, seasonYear) {
  const name = weekDisplayLabel(weekNumber);
  return seasonYear != null && seasonYear !== "" ? `${name} (${seasonYear})` : name;
}

function postseasonWeekNumberForRound(round) {
  const r = Number(round);
  if (!Number.isFinite(r) || r < 1) return null;
  const week = POSTSEASON_WEEK_MIN + r - 1;
  if (week > POSTSEASON_WEEK_MAX) return null;
  return week;
}

module.exports = {
  POSTSEASON_WEEK_MIN,
  POSTSEASON_WEEK_MAX,
  isPostseasonWeekNumber,
  postseasonRound,
  weekDisplayLabel,
  weekScopeLabel,
  postseasonWeekNumberForRound,
};
