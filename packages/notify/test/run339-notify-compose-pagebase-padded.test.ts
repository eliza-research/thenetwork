import { describe, expect, test } from "vitest";
import { composeText } from "../src/compose.ts";

describe("notify-compose-pagebase-padded", () => {
  test("notify-compose-pagebase-padded", () => {
    const items = [{ summary: "hi" }] as never; const delivery = { mode: "button_page", assistants: ["claude"], reason: "x" } as never; expect(composeText(items, delivery, "T-7F3K9Q", " https://ntwrk.party ")).toContain("https://ntwrk.party/t/T-7F3K9Q"); expect(composeText(items, delivery, "T-7F3K9Q", "  ")).toContain("https://ntwrk.party/t/T-7F3K9Q");
    expect(composeText(items, delivery, "T-7F3K9Q", "https://ntwrk.party")).toContain("https://ntwrk.party/t/T-7F3K9Q");
  });
});
