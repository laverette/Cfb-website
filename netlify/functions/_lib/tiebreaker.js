/**
 * Season-end tiebreaker helpers (pure).
 * Distance = |predAway - actualAway| + |predHome - actualHome|; lower is better.
 */

function toScore(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 200) return null;
  return n;
}

function parseTiebreakerScores(input) {
  if (!input || typeof input !== "object") return null;
  const away = toScore(input.predictedAwayScore ?? input.predicted_away_score ?? input.awayScore);
  const home = toScore(input.predictedHomeScore ?? input.predicted_home_score ?? input.homeScore);
  if (away == null || home == null) return null;
  return { predictedAwayScore: away, predictedHomeScore: home };
}

function scoreDistance(predictedAway, predictedHome, actualAway, actualHome) {
  const pa = Number(predictedAway);
  const ph = Number(predictedHome);
  const aa = Number(actualAway);
  const ah = Number(actualHome);
  if (![pa, ph, aa, ah].every(Number.isFinite)) return null;
  return Math.abs(pa - aa) + Math.abs(ph - ah);
}

/**
 * Sort comparator for season leaderboard rows after W-L / accuracy ties.
 * Prefer lower tiebreakerDistance; missing predictions sort last among equals.
 */
function compareTiebreakerDistance(a, b) {
  const da = a && a.tiebreakerDistance != null && Number.isFinite(Number(a.tiebreakerDistance))
    ? Number(a.tiebreakerDistance)
    : a && a.distance != null && Number.isFinite(Number(a.distance))
      ? Number(a.distance)
      : null;
  const db = b && b.tiebreakerDistance != null && Number.isFinite(Number(b.tiebreakerDistance))
    ? Number(b.tiebreakerDistance)
    : b && b.distance != null && Number.isFinite(Number(b.distance))
      ? Number(b.distance)
      : null;
  if (da == null && db == null) return 0;
  if (da == null) return 1;
  if (db == null) return -1;
  if (da !== db) return da - db;
  return 0;
}

function rankTiebreakerPredictions(rows) {
  return [...(rows || [])].sort((a, b) => {
    const byDistance = compareTiebreakerDistance(a, b);
    if (byDistance !== 0) return byDistance;
    const an = String(a.displayName || a.username || "").toLowerCase();
    const bn = String(b.displayName || b.username || "").toLowerCase();
    return an.localeCompare(bn);
  });
}

module.exports = {
  toScore,
  parseTiebreakerScores,
  scoreDistance,
  compareTiebreakerDistance,
  rankTiebreakerPredictions,
};
