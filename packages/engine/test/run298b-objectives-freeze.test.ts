import { describe, expect, test } from "vitest";
import { OBJECTIVES, objectivesFor } from "../src/packs/network/taxonomy.ts";

describe("OBJECTIVES freeze", () => {
  test("the definitions are frozen and still match", () => {
    expect(Object.isFrozen(OBJECTIVES)).toBe(true);
    expect(OBJECTIVES.every((o) => Object.isFrozen(o) && Object.isFrozen(o.needs) && Object.isFrozen(o.interests))).toBe(true);
    expect(objectivesFor("I want to start a band").map((o) => o.id)).toContain("start_band");
  });
});
