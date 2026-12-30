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

  test("dayparts stated together all apply to their day run", () => {
    expect(overlap([], "tue morning and evening", [], "tue evening")).toBeGreaterThan(0);
    expect(overlap([], "tue morning and evening", [], "tue morning")).toBeGreaterThan(0);
    expect(overlap([], "tue mornings & evenings", [], "tue evening")).toBeGreaterThan(0);
    expect(overlap([], "weekday mornings and evenings", [], "wed evening")).toBeGreaterThan(0);
    expect(overlap([], "weekday mornings and evenings", [], "wed afternoon")).toBe(0);
    expect(overlap([], "mornings and evenings tue", [], "tue evening")).toBeGreaterThan(0);
    // Parts stay with their own day when a second day follows.
    expect(overlap([], "tue evening and thu morning", [], "tue morning")).toBe(0);
    expect(overlap([], "tue evening and thu morning", [], "thu evening")).toBe(0);
    expect(overlap([], "tue evening and thu morning", [], "thu morning")).toBeGreaterThan(0);
  });

  test("an ampersand joins a day run like a slash does", () => {
    expect(overlap([], "tue & thu evenings", [], "tue morning")).toBe(0);
    expect(overlap([], "tue & thu evenings", [], "tue evening")).toBeGreaterThan(0);
    expect(overlap([], "tue & thu evenings", [], "thu evening")).toBeGreaterThan(0);
    expect(overlap([], "tue+thu evenings", [], "wed evening")).toBe(0);
  });

  test("the existing free:mon_eve form still parses", () => {
    expect(overlap(["free:mon_eve"], "mon_eve", ["free:mon_eve"], "mon_eve")).toBe(1);
    expect(overlap(["free:mon_eve"], "mon_eve", ["free:thu_eve"], "thu_eve")).toBe(0);
  });
});
