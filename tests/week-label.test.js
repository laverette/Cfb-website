const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isPostseasonWeekNumber,
  weekDisplayLabel,
  weekScopeLabel,
  postseasonWeekNumberForRound,
} = require("../netlify/functions/_lib/week-label");

test("regular weeks keep Week N labels", () => {
  assert.equal(isPostseasonWeekNumber(15), false);
  assert.equal(weekDisplayLabel(12), "Week 12");
  assert.equal(weekScopeLabel(1, 2026), "Week 1 (2026)");
});

test("weeks 16+ are postseason slates", () => {
  assert.equal(isPostseasonWeekNumber(16), true);
  assert.equal(weekDisplayLabel(16), "Postseason");
  assert.equal(weekDisplayLabel(17), "Postseason 2");
  assert.equal(weekScopeLabel(16, 2026), "Postseason (2026)");
  assert.equal(postseasonWeekNumberForRound(1), 16);
  assert.equal(postseasonWeekNumberForRound(2), 17);
  assert.equal(postseasonWeekNumberForRound(6), null);
});
