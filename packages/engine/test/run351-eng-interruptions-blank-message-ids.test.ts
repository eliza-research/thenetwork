import { describe, expect, test } from "vitest";
import { interruptionsUsed } from "../src/attention.ts";

describe("eng-interruptions-blank-message-ids", () => {
  test("eng-interruptions-blank-message-ids", () => {
    const entry = (messageId: string) => ({ messageId, memberId: "m1", at: 1000, kind: "digest", itemIds: [], countsAgainstCap: true }) as never;
    expect(interruptionsUsed([entry(""), entry(""), entry("a"), entry("a")], "m1" as never, 2000, 7)).toBe(3);
    expect(interruptionsUsed([entry("a")], "m1" as never, 2000, 7)).toBe(1);
  });
});
