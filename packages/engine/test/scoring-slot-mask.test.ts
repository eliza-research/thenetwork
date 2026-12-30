import { fromLocal } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { slotOverlapScore } from "../src/scoring.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

const NOW = fromLocal(2026, 11, 16, 10, "America/New_York");

function overlap(aTags: string[], aValue: string, bTags: string[], bValue: string): number | undefined {
  const input = emptyInput(NOW);
  input.members.push(baseMember("u1", { homeCity: "nyc" }), baseMember("u2", { homeCity: "nyc" }));
  input.facets.push(
    { id: "av1", memberId: "u1", kind: "availability_pattern", value: aValue, tags: aTags, scope: "matchable", confidence: 1, provenance: "said" },
    { id: "av2", memberId: "u2", kind: "availability_pattern", value: bValue, tags: bTags, scope: "matchable", confidence: 1, provenance: "said" },
  );
  const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed);
  return slotOverlapScore(w, ["u1", "u2"]);
}

describe("availability slot mask", () => {
  test("a part-before-day tag keeps only that part", () => {
    expect(overlap(["evening:Tue"], "", ["free:tue_morning"], "")).toBe(0);
    expect(overlap(["evening:Tue"], "", ["free:tue_eve"], "")).toBe(1);
  });

  test("plural parts and days keep only that part", () => {
    expect(overlap([], "tue evenings", [], "tue morning")).toBe(0);
    expect(overlap([], "weekend mornings", [], "sat evening")).toBe(0);
    expect(overlap([], "sundays", [], "sun morning")).toBeGreaterThan(0);
  });

  test("a trailing part covers a day run", () => {
    expect(overlap([], "calendar usually free Tue/Thu evenings", [], "tue morning")).toBe(0);
    expect(overlap([], "calendar usually free Tue/Thu evenings", [], "thu evening")).toBeGreaterThan(0);
  });

  test("a day range covers the days between its endpoints", () => {
    expect(overlap([], "mon-fri evenings", [], "wed evening")).toBeGreaterThan(0);
    expect(overlap([], "monday through friday mornings", [], "thu morning")).toBeGreaterThan(0);
    expect(overlap([], "Mon.-Fri. evenings", [], "wed evening")).toBeGreaterThan(0);
    expect(overlap([], "fri-mon mornings", [], "sun morning")).toBeGreaterThan(0);
    expect(overlap([], "mon-fri evenings", [], "sat evening")).toBe(0);
    expect(overlap([], "tue/thu evenings", [], "wed evening")).toBe(0);
    expect(overlap([], "mon-wed-fri evenings", [], "tue evening")).toBeGreaterThan(0);
    expect(overlap([], "mon-wed-fri evenings", [], "thu evening")).toBe(0);
    expect(overlap([], "mon-wed-fri evenings", [], "fri evening")).toBeGreaterThan(0);
    expect(overlap([], "mon to fri evenings", [], "wed evening")).toBeGreaterThan(0);
    expect(overlap([], "mon thru fri evenings", [], "wed evening")).toBeGreaterThan(0);
    expect(overlap([], "tue. evenings", [], "tue evening")).toBeGreaterThan(0);
    expect(overlap([], "tue. evenings", [], "wed evening")).toBe(0);
  });

  test("a refused slot does not score as free", () => {
    expect(overlap([], "free weekends, not Sunday", [], "sun morning")).toBe(0);
    expect(overlap([], "free weekends, not Sunday", [], "sat morning")).toBeGreaterThan(0);
    expect(overlap([], "free weekday evenings, not Friday", [], "fri evening")).toBe(0);
    expect(overlap([], "free weekday evenings, not Friday", [], "thu evening")).toBeGreaterThan(0);
    expect(overlap([], "busy Monday, free Thursday evening", [], "mon morning")).toBe(0);
    expect(overlap([], "busy Monday, free Thursday evening", [], "thu evening")).toBeGreaterThan(0);
    expect(overlap([], "free weekends, not evenings", [], "sat evening")).toBe(0);
    expect(overlap([], "free weekends, not mornings", [], "sat morning")).toBe(0);
    expect(overlap([], "free weekends, not mornings", [], "sun morning")).toBe(0);
    expect(overlap([], "free weekends, not mornings", [], "sat evening")).toBeGreaterThan(0);
    expect(overlap([], "free weekends not mornings", [], "sat morning")).toBe(0);
    expect(overlap([], "free weekends not mornings", [], "sat evening")).toBeGreaterThan(0);
    expect(overlap([], "free weekends except sun morning", [], "sun morning")).toBe(0);
    expect(overlap([], "free weekends except sun morning", [], "sat morning")).toBeGreaterThan(0);
    expect(overlap([], "not weekends", [], "sat morning")).toBeUndefined();
    expect(overlap([], "unavailable weekday evenings", [], "tue evening")).toBeUndefined();
    expect(overlap([], "not busy Monday", [], "mon morning")).toBeGreaterThan(0);
    expect(overlap([], "Mon.-Fri. evenings except Friday", [], "wed evening")).toBeGreaterThan(0);
    expect(overlap([], "Mon.-Fri. evenings except Friday", [], "fri evening")).toBe(0);
    expect(overlap([], "I don't mind Saturday mornings", [], "sat morning")).toBe(1);
    expect(overlap([], "I do not mind Saturday mornings", [], "sat morning")).toBe(1);
  });

  test("a refusal carries across clauses until a positive cue", () => {
    expect(overlap([], "not Monday, free Tuesday", [], "tue morning")).toBeGreaterThan(0);
    expect(overlap([], "not Monday, free Tuesday", [], "mon morning")).toBe(0);
    expect(overlap([], "not Monday, Tuesday evening", [], "tue evening")).toBeUndefined();
    expect(overlap([], "free Wednesday, not Monday, Tuesday evening", [], "tue evening")).toBe(0);
    expect(overlap([], "free Wednesday, not Monday, Tuesday evening", [], "wed evening")).toBeGreaterThan(0);
    expect(overlap([], "free Wednesday, not Monday, free Tuesday evening", [], "tue evening")).toBeGreaterThan(0);
  });

  test("a refused value subtracts a tag-stated slot", () => {
    expect(overlap(["free:tue_eve"], "not Tuesday evening", [], "tue evening")).toBeUndefined();
    expect(overlap(["free:tue_eve"], "not Tuesday evening, free Wednesday evening", [], "tue evening")).toBe(0);
    expect(overlap(["free:tue_eve"], "not Tuesday evening, free Wednesday evening", [], "wed evening")).toBeGreaterThan(0);
    expect(overlap(["free:tue"], "not Tuesday evening, free Wednesday evening", [], "tue morning")).toBeGreaterThan(0);
    expect(overlap(["free:tue"], "not Tuesday evening, free Wednesday evening", [], "tue evening")).toBe(0);
  });

  test("the existing free:mon_eve form still parses", () => {
    expect(overlap(["free:mon_eve"], "mon_eve", ["free:mon_eve"], "mon_eve")).toBe(1);
    expect(overlap(["free:mon_eve"], "mon_eve", ["free:thu_eve"], "thu_eve")).toBe(0);
  });
});
