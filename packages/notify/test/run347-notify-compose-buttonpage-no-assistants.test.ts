import { describe, expect, test } from "vitest";
import { composeText } from "../src/compose.ts";

describe("notify-compose-buttonpage-no-assistants", () => {
  test("notify-compose-buttonpage-no-assistants", () => {
    { expect(() => composeText([{ summary: "hi" }] as never, { mode: "button_page", assistants: [] as never, reason: "x" }, "T-7F3K9Q")).toThrow(/needs an assistant/); }
    { expect(composeText([{ summary: "hi" }] as never, { mode: "button_page", assistants: ["claude"], reason: "x" }, "T-7F3K9Q")).toContain("ntwrk.party"); }
  });
});
