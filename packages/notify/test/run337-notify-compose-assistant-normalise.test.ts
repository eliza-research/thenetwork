import { describe, expect, test } from "vitest";
import { composeText } from "../src/compose.ts";

describe("notify-compose-assistant-normalise", () => {
  test("notify-compose-assistant-normalise", () => {
    const text = composeText([{ summary: "hi" }] as never, { mode: "deeplink", assistant: " Claude ", reason: "x" } as never, "T-ABC234"); expect(text).toContain("Claude"); expect(text).toContain("claude.ai");
    expect(composeText([{ summary: "hi" }] as never, { mode: "deeplink", assistant: "claude", reason: "x" }, "T-ABC234")).toContain("Claude");
  });
});
