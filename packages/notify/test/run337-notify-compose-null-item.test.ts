import { describe, expect, test } from "vitest";
import { composeThreadText } from "../src/compose.ts";

describe("notify-compose-null-item", () => {
  test("notify-compose-null-item", () => {
    expect(composeThreadText([{ summary: "Dinner" }, null, "x", { summary: "Later" }] as never)).toBe("Dinner\nLater");
    expect(composeThreadText([{ summary: "Dinner" }] as never)).toBe("Dinner");
    expect(composeThreadText([{ summary: "Dinner" }, {}, { summary: 42 }, { summary: "Later" }] as never)).toBe("Dinner\nLater");
  });
});
