import { describe, expect, test } from "vitest";
import { statusText } from "../src/brand/landing.ts";

describe("ui-statusline-padded-join-message-number", () => {
  test("ui-statusline-padded-join-message-number", () => {
    expect(statusText("TextTheNumber", "Claude", { joinMessage: "  join peon  ", textLine: "  +12125550100  " })).not.toContain("  join"); expect(statusText("TextTheNumber", "Claude", { joinMessage: "  join peon  ", textLine: "  +12125550100  " })).toContain("+12125550100");
    expect(statusText("StatusEmpty", "Claude", { joinMessage: "join peon", textLine: "+12125550100" })).toBe("");
  });
});
