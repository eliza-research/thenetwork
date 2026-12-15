import { describe, expect, test } from "vitest";
import { composeText } from "../src/compose.ts";

describe("notify-compose-delivery-null", () => {
  test("notify-compose-delivery-null", () => {
    { const item = { summary: "Dinner at 7." } as never; expect(() => composeText([item], null as never)).toThrow(/delivery decision/); }
    { const item = { summary: "Dinner at 7." } as never; expect(composeText([item], { mode: "thread", reason: "test" })).toContain("Dinner at 7."); }
    { const item = { summary: "Dinner at 7." } as never; expect(() => composeText([item], [] as never, "T-7F3K9Q")).toThrow(/delivery decision/); }
    { const item = { summary: "Dinner at 7." } as never; expect(() => composeText([item], {} as never, "T-7F3K9Q")).toThrow(/delivery decision/); }
  });
});
