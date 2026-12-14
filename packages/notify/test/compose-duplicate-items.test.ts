import { describe, expect, it } from "vitest";
import { composeThreadText } from "../src/compose.ts";
import type { InboxItem } from "../src/types.ts";

const item = (id: string, summary: string) => ({ id, summary }) as InboxItem;

describe("composeThreadText duplicate items", () => {
  it("the same inbox item twice is shown and counted once", () => {
    const a = item("inb_1", "First update"), b = item("inb_2", "Second update");
    expect(composeThreadText([a, a, b])).toBe(composeThreadText([a, b]));
    expect(composeThreadText([a, a])).toBe("First update");
  });

  it("items without a real id are not the same item", () => {
    const noId = (summary: string) => ({ summary }) as InboxItem;
    expect(composeThreadText([noId("Alpha"), noId("Beta")])).toBe("Alpha\nBeta");
    expect(composeThreadText([item("", "Alpha"), item("", "Beta")])).toBe("Alpha\nBeta");
  });
});
