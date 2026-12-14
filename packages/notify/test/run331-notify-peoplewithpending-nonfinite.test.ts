import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-peoplewithpending-nonfinite", () => {
  test("notify-peoplewithpending-nonfinite", async () => {
    const store = new MemoryNotifyStore(); await store.addItem({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "requested" as const, summary: "Dinner at 7." }, 1000); expect(await store.peopleWithPending(Number.NaN)).toEqual([]);
    expect(await store.peopleWithPending(2000)).toEqual(["p1"]);
  });
});
