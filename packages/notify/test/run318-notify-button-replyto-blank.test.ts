import { describe, expect, test } from "vitest";
import { buttonPageButtons } from "../src/links.ts";

describe("notify-button-replyto-blank", () => {
  test("notify-button-replyto-blank", () => {
    expect(buttonPageButtons("T-7F3K9Q", ["claude"], "   ")).toHaveLength(1);
    expect(buttonPageButtons("T-7F3K9Q", ["claude"], " +15555550100 ").at(-1)?.href).toBe("sms:+15555550100");
  });
});
