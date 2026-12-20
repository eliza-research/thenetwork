import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";

const row = (picked: unknown) => ({ type: "time_answer", at: 0, actor_id: "m1", payload: { memberId: "m1", picked } }) as never;

describe("picked time keys in event lines", () => {
  test("malformed entries are dropped, not rendered as objects or blanks", () => {
    expect(describeEvent(row(["a", {}, null, "", 1, " c "])).text).toContain("picked a, c");
  });
  test("no readable pick still reads as none", () => {
    expect(describeEvent(row([{}, null])).text).toContain("picked none");
    expect(describeEvent(row(["a", "c"])).text).toContain("picked a, c");
  });
});
