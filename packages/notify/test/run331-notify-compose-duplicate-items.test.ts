import { describe, expect, test } from "vitest";
import { composeText, composeThreadText } from "../src/compose.ts";

describe("notify-compose-duplicate-items", () => {
  test("notify-compose-duplicate-items", () => {
    const item = { id: "inb_1", summary: "Dinner at 7." } as never; expect(composeThreadText([item, item])).toBe("Dinner at 7.");
    expect(composeText([item, item], { mode: "button_page", assistants: ["claude"], reason: "test" }, "T-234567")).toContain("You have a new update"); expect(composeThreadText([item])).toBe("Dinner at 7.");
  });
});
