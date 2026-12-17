import { describe, expect, it } from "vitest";
import { threadUpdateBody } from "../service/thread-updates.ts";
import type { InboxItem } from "../../notify/src/types.ts";

const item = (summary: string) => ({ summary }) as InboxItem;

describe("thread update body blank summaries", () => {
  it("does not spend a line on a blank summary", () => {
    expect(threadUpdateBody([item("   "), item("Plan confirmed")], 0)).toBe("Plan confirmed");
    expect(threadUpdateBody([item("  ")], 0)).toBe("You have no new updates from The Network.");
    expect(threadUpdateBody([item("One"), item("Two")], 0)).toBe("One\nTwo");
  });
});
