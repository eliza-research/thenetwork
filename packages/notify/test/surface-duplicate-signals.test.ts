import { describe, expect, it } from "vitest";
import { resolveDelivery, type SurfaceSignal } from "../src/surface.ts";

const sig = (surface: SurfaceSignal["surface"]): SurfaceSignal =>
  ({ surface, active: true, acted: 1, ignored: 0, ignoredStreak: 0 });

describe("resolveDelivery duplicate signals", () => {
  it("lists each assistant once on the button page", () => {
    const d = resolveDelivery({ channel: "sms", explicit: "claude" }, [sig("claude"), sig("claude"), sig("chatgpt"), sig("chatgpt")], 1000);
    expect(d.mode).toBe("button_page");
    if (d.mode === "button_page") expect(d.assistants).toEqual(["claude", "chatgpt"]);
  });
});
