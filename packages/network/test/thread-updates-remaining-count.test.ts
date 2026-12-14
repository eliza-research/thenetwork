import { describe, expect, test } from "vitest";
import { threadUpdateBody } from "../service/thread-updates.ts";
import type { InboxItem } from "../../notify/src/types.ts";

const items = [{ summary: "hi" }] as unknown as InboxItem[];

describe("threadUpdateBody remaining count", () => {
  test("a fractional or infinite remainder never reaches the member", () => {
    expect(threadUpdateBody(items, 1.5)).toBe("hi\n+2 more. Reply \"updates\" to see them.");
    expect(threadUpdateBody(items, Number.POSITIVE_INFINITY)).toBe("hi");
    expect(threadUpdateBody(items, Number.NaN)).toBe("hi");
  });

  test("whole remainders read as before", () => {
    expect(threadUpdateBody(items, 3)).toBe("hi\n+3 more. Reply \"updates\" to see them.");
    expect(threadUpdateBody(items, 0)).toBe("hi");
    expect(threadUpdateBody([], 3)).toContain("no new updates");
  });
});
