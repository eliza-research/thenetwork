import { describe, expect, test } from "vitest";
import { buttonPageButtons } from "../src/links.ts";

describe("notify-button-replyto-formatted", () => {
  test("notify-button-replyto-formatted", () => {
    expect(buttonPageButtons("T-7F3K9Q", [], "+1 (212) 555-0100")).toEqual([{ label: "Reply by text", href: "sms:+12125550100" }]);
    expect(buttonPageButtons("T-7F3K9Q", [], "+12125550100")).toEqual([{ label: "Reply by text", href: "sms:+12125550100" }]);
    expect(buttonPageButtons("T-7F3K9Q", [], "+12125550100?body=hi")).toEqual([]);
  });
});
