/**
 * Season-end tiebreaker scoring + ranking helpers.
 * Run: node --test tests/tiebreaker.test.js
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  parseTiebreakerScores,
  scoreDistance,
  compareTiebreakerDistance,
  rankTiebreakerPredictions,
} = require(path.join(__dirname, "../netlify/functions/_lib/tiebreaker"));
const { rankRows } = require(path.join(__dirname, "../netlify/functions/db"));

describe("tiebreaker score parsing", () => {
  it("accepts integer scores for both teams", () => {
    assert.deepEqual(parseTiebreakerScores({ predictedAwayScore: 24, predictedHomeScore: 31 }), {
      predictedAwayScore: 24,
      predictedHomeScore: 31,
    });
  });

  it("rejects missing, negative, non-integer, or out-of-range scores", () => {
    assert.equal(parseTiebreakerScores(null), null);
    assert.equal(parseTiebreakerScores({ predictedAwayScore: 24 }), null);
    assert.equal(parseTiebreakerScores({ predictedAwayScore: -1, predictedHomeScore: 10 }), null);
    assert.equal(parseTiebreakerScores({ predictedAwayScore: 10.5, predictedHomeScore: 10 }), null);
    assert.equal(parseTiebreakerScores({ predictedAwayScore: 201, predictedHomeScore: 10 }), null);
  });
});

describe("tiebreaker distance", () => {
  it("sums absolute errors on both scores", () => {
    assert.equal(scoreDistance(24, 31, 21, 28), 6);
    assert.equal(scoreDistance(21, 28, 21, 28), 0);
  });
});

describe("season ranking with tiebreaker", () => {
  it("breaks equal W-L with closer score prediction", () => {
    const rows = rankRows(
      [
        {
          userId: 1,
          displayName: "Alice",
          username: "alice",
          correctPicks: 100,
          accuracy: 0.8,
          gradedPicks: 125,
          totalPicks: 125,
          tiebreakerDistance: 12,
        },
        {
          userId: 2,
          displayName: "Bob",
          username: "bob",
          correctPicks: 100,
          accuracy: 0.8,
          gradedPicks: 125,
          totalPicks: 125,
          tiebreakerDistance: 3,
        },
      ],
      { useTiebreaker: true }
    );
    assert.equal(rows[0].username, "bob");
    assert.equal(rows[1].username, "alice");
  });

  it("keeps missing predictions behind people who entered one", () => {
    const rows = rankRows(
      [
        {
          userId: 1,
          displayName: "NoTB",
          username: "notb",
          correctPicks: 50,
          accuracy: 0.7,
          gradedPicks: 70,
          totalPicks: 70,
          tiebreakerDistance: null,
        },
        {
          userId: 2,
          displayName: "HasTB",
          username: "hastb",
          correctPicks: 50,
          accuracy: 0.7,
          gradedPicks: 70,
          totalPicks: 70,
          tiebreakerDistance: 40,
        },
      ],
      { useTiebreaker: true }
    );
    assert.equal(rows[0].username, "hastb");
    assert.equal(compareTiebreakerDistance(rows[0], rows[1]), -1);
  });
});

describe("tiebreaker prediction board order", () => {
  it("sorts closest predictions first", () => {
    const ranked = rankTiebreakerPredictions([
      { username: "far", predictedAwayScore: 14, predictedHomeScore: 52, distance: 28 },
      { username: "close", predictedAwayScore: 20, predictedHomeScore: 31, distance: 13 },
      { username: "mid", predictedAwayScore: 14, predictedHomeScore: 35, distance: 15 },
    ]);
    assert.deepEqual(
      ranked.map((r) => r.username),
      ["close", "mid", "far"]
    );
  });
});
