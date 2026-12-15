import { describe, expect, test } from "vitest";
import { sortCapitalEventsForReplay } from "../src/capital.ts";

describe("net-capital-replay-nan-time", () => {
  test("net-capital-replay-nan-time", () => {
    const events = [{ id: "bad", t: Number.NaN, type: "invite" }, { id: "late", t: 2000, type: "invite" }, { id: "early", t: 1000, type: "invite" }] as never[];
    expect(sortCapitalEventsForReplay(events).map(e => e.id)).toEqual(["early", "late", "bad"]);
  });
});
