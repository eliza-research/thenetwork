import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (kinds: unknown) => ({ type: "abuse_disclosed", at: 0, payload: { memberId: "m1", kinds } }) as never;
describe("abuse kinds in event lines", () => {
  test("the same kind listed twice is stated once", () => {
    const e = describeEvent(row(["threat_of_harm", "threat_of_harm", "stalking"]));
    expect(e.text).toBe("m1 told us about harm by someone else (threat of harm, stalking)");
  });
});
