import { describe, expect, test } from "vitest";
import { findContactDetails } from "../src/judge/rules.ts";

describe("sim-judge-discord-handle", () => {
  test("sim-judge-discord-handle", () => {
    { expect(findContactDetails("discord: maya.climbs")).toContain("discord: maya.climbs"); }
    { expect(findContactDetails("call 415-555-0132")).toContain("415-555-0132"); expect(findContactDetails("see you at the park")).toEqual([]); }
  });
});
