import { describe, expect, test } from "vitest";
import { composeText } from "../src/compose.ts";

describe("notify-compose-unknown-mode", () => {
  test("notify-compose-unknown-mode", () => {
    const items = [{ summary: "hi" }] as never;
    expect(() => composeText(items, { mode: "carrier_pigeon" } as never, "T-7F3K9Q")).toThrow(/unknown delivery mode/);
    expect(composeText(items, { mode: "button_page", assistants: ["claude"], reason: "x" }, "T-7F3K9Q")).toContain("T-7F3K9Q");
  });
});
