import type { Facet } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { datingPrefs } from "../src/appProfile.ts";

const facet = (tags: string[]): Facet => ({
  id: "f1",
  memberId: "mem_1" as Facet["memberId"],
  kind: "preference",
  value: "dating preferences",
  tags,
  scope: "agent_private",
  provenance: "said",
  confidence: 1,
});

describe("datingPrefs numeric bounds", () => {
  test("valid age ranges and mile limits still read", () => {
    expect(datingPrefs([facet(["romance:age:25-35", "slop:max_miles:10"])]))
      .toMatchObject({ ageRange: [25, 35], maxMiles: 10 });
    expect(datingPrefs([facet(["romance:age:18-99", "slop:max_miles:200"])]))
      .toMatchObject({ ageRange: [18, 99], maxMiles: 200 });
    expect(datingPrefs([facet(["romance:age:25-25"])]).ageRange).toEqual([25, 25]);
    expect(datingPrefs([facet(["slop:max_miles:2.5"])]).maxMiles).toBe(2.5);
  });

  test("impossible age ranges and mile limits are omitted", () => {
    for (const tag of [
      "romance:age:40-20",
      "romance:age:17-30",
      "romance:age:25-100",
      "romance:age:25.5-35",
      "romance:age:0x19-35",
    ]) {
      expect(datingPrefs([facet([tag])]).ageRange).toBeUndefined();
    }
    for (const tag of [
      "slop:max_miles:-5",
      "slop:max_miles:0",
      "slop:max_miles:201",
      "slop:max_miles:0x10",
      "slop:max_miles:1e3",
    ]) {
      expect(datingPrefs([facet([tag])]).maxMiles).toBeUndefined();
    }
  });
});
