import { describe, expect, test } from "vitest";
import { extractProfile } from "../src/classify.ts";

// A fresh affirmative want clause after a comma restarts the ask: the
// negation in the earlier clause must not scope over it and record the
// thing the member just asked for as not wanted.
describe("extractProfile negation restart clause", () => {
  test("a restarted want is a desire, not a refusal", () => {
    const p = extractProfile("not looking for a date, looking for friends", "nyc");
    expect(p.notWanted).not.toContain("new_friends");
    expect(p.desireIds).toContain("new_friends");
    expect(p.negatedAsk).toBe(false);
  });

  test("the refused want stays refused and the restarted want is kept", () => {
    const p = extractProfile("no dating, looking for friends", "nyc");
    expect(p.notWanted).toContain("dating");
    expect(p.notWanted).not.toContain("new_friends");
    expect(p.desireIds).toContain("new_friends");
  });

  test("a restarted interest cue is kept", () => {
    const p = extractProfile("not into hiking, interested in cooking", "nyc");
    expect(p.interests).toContain("cooking");
  });

  test("a plain negated list stays negated", () => {
    const p = extractProfile("no hiking, camping, or running", "nyc");
    expect(p.interests).not.toContain("camping");
    expect(p.interests).not.toContain("running");
  });
});
