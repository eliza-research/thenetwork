import { describe, expect, it } from "vitest";
import { resolveDelivery, type SurfaceSignal } from "../src/surface.ts";

const sig = (surface: SurfaceSignal["surface"]): SurfaceSignal => ({ surface, active: true, acted: 1, ignored: 0, ignoredStreak: 0, lastUsedAt: 1000 });

describe("resolveDelivery duplicate assistants", () => {
  it("lists each assistant once on the button page", () => {
    const delivery = resolveDelivery({ channel: "sms", explicit: "claude" }, [sig("claude"), sig("claude"), sig("grok")], 1000);
    expect(delivery.mode).toBe("button_page");
    if (delivery.mode === "button_page") expect(delivery.assistants).toEqual(["claude", "grok"]);
  });
});
