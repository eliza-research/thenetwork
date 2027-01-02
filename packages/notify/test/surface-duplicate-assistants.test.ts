import { describe, expect, test } from "vitest";
import { resolveDelivery, type SurfaceSignal } from "../src/surface.ts";

const sig = (surface: SurfaceSignal["surface"]): SurfaceSignal =>
  ({ surface, active: true, acted: 1, ignored: 0, ignoredStreak: 0 });

describe("resolveDelivery with duplicate signals", () => {
  test("the button page lists each assistant once", () => {
    const d = resolveDelivery(
      { channel: "sms", explicit: "chatgpt" },
      [sig("chatgpt"), sig("claude"), sig("claude"), sig("grok"), sig("grok")],
      1000,
    );
    expect(d.mode).toBe("button_page");
    if (d.mode === "button_page") expect(d.assistants).toEqual(["chatgpt", "claude", "grok"]);
  });
  test("a single signal is unchanged", () => {
    const d = resolveDelivery({ channel: "sms", explicit: "claude" }, [sig("claude")], 1000);
    expect(d.mode).toBe("button_page");
    if (d.mode === "button_page") expect(d.assistants).toEqual(["claude"]);
  });
});
