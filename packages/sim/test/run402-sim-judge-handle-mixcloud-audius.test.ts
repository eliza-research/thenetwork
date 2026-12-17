import { describe, expect, test } from "vitest";
import { findContactDetails } from "../src/judge/rules.ts";

describe("sim-judge-handle-mixcloud-audius", () => {
  test("sim-judge-handle-mixcloud-audius", () => {
    expect(findContactDetails("mixcloud: maya.climbs")).toEqual(["mixcloud: maya.climbs"]); expect(findContactDetails("audius: maya.climbs")).toEqual(["audius: maya.climbs"]);
    expect(findContactDetails("instagram: maya.climbs")).toEqual(["instagram: maya.climbs"]); expect(findContactDetails("Coffee Saturday?")).toEqual([]);
  });
});
