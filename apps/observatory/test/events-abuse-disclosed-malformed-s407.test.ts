import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";

const row = (kinds: unknown) => ({ type: "abuse_disclosed", at: 0, actor_id: "m1", payload: { memberId: "m1", kinds } }) as never;

describe("abuse_disclosed kinds in event lines", () => {
  test("malformed entries are dropped, not rendered as objects or blanks", () => {
    expect(describeEvent(row(["physical_harm", {}, null, "", 1])).text).toContain("(physical harm)");
  });
  test("no readable kind reads as unspecified", () => {
    expect(describeEvent(row([])).text).toContain("(unspecified)");
    expect(describeEvent(row([{}, null])).text).toContain("(unspecified)");
    expect(describeEvent(row("physical_harm")).text).toContain("(unspecified)");
  });
});
