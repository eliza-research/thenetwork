import { describe, expect, test } from "vitest";
import { queuePolicy } from "../src/wiring.ts";

describe("notify-queuepolicy-row-id", () => {
  test("notify-queuepolicy-row-id", async () => {
    const policy = queuePolicy({ stillNeeded: async () => true }, { now: () => 1000 } as never); expect((await policy({ id: 42 } as never, false)).ok).toBe(false); expect((await policy(null as never, false)).ok).toBe(false);
    expect((await policy({ id: "ext_1" }, false)).ok).toBe(true);
  });
});
