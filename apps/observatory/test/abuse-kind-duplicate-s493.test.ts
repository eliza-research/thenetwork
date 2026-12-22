import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (kinds: unknown) => ({ type: "abuse_disclosed", at: 0, payload: { memberId: "m1", kinds } }) as never;
describe("abuse-disclosed kinds in event lines", () => {
  test("the same kind listed twice is stated once", () => {
    const e = describeEvent(row(["physical_harm", "physical_harm", "threats"]), id => ({ m1: "Ana" })[id] ?? id);
    expect(e.text).toBe("Ana told us about harm by someone else (physical harm, threats)");
  });
});
