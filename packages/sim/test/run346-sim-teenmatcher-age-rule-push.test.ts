import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("sim-teenmatcher-age-rule-push", () => {
  test("sim-teenmatcher-age-rule-push", () => {
    { const source = readFileSync(new URL("../src/apps/friends/packMatcher.ts", import.meta.url), "utf8"); expect(source).toContain("if (!rosterAge(s, members, roster, proposal, ctx.week).ruleOk) continue;"); }
    { expect(source).toContain("friendsTeenMatcher"); }
  });
});
