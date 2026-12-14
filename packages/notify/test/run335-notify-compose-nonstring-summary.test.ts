import { describe, expect, test } from "vitest";
import { composeThreadText } from "../src/compose.ts";

describe("notify-compose-nonstring-summary", () => {
  test("notify-compose-nonstring-summary", () => {
    expect(composeThreadText([{ summary: 42 }, { summary: "Dinner at 7" }] as never)).toContain("Dinner at 7");
    expect(composeThreadText([{ summary: "Dinner at 7" }] as never)).toBe("Dinner at 7");
  });
});
