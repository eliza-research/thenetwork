import { describe, expect, test } from "vitest";
import { extractProfile } from "../src/classify.ts";

// A bare "no <thing>" after a comma is a refusal of that thing, the same as
// at the start of the sentence ("no hiking"). It must not be stored as an
// interest or a desire.
describe("extractProfile bare-no refusal after a comma", () => {
  test("a refused interest after a comma is not stored", () => {
    const p = extractProfile("I love cooking, no hiking", "nyc");
    expect(p.interests).toContain("cooking");
    expect(p.interests).not.toContain("hiking");
  });

  test("a refused want after a comma is not wanted, not desired", () => {
    const p = extractProfile("looking for friends, no dating", "nyc");
    expect(p.desireIds).toContain("new_friends");
    expect(p.desireIds).not.toContain("dating");
    expect(p.notWanted).toContain("dating");
  });

  test("the refusal scopes over the rest of its list", () => {
    const p = extractProfile("I love cooking, no hiking or camping", "nyc");
    expect(p.interests).toContain("cooking");
    expect(p.interests).not.toContain("hiking");
    expect(p.interests).not.toContain("camping");
  });

  test("a no-problem idiom is not a refusal", () => {
    const p = extractProfile("I love cooking, no problem with hiking", "nyc");
    expect(p.interests).toContain("cooking");
    expect(p.interests).toContain("hiking");
  });
});
