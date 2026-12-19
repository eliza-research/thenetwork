import { afterEach, describe, expect, test, vi } from "vitest";
import { sendSiteEvent } from "../src/telemetry.ts";

describe("sendSiteEvent body cap", () => {
  afterEach(() => vi.unstubAllGlobals());

  test("a payload under 2048 characters but over 2048 bytes is not sent", () => {
    const beacon = vi.fn(() => true);
    vi.stubGlobal("window", {
      location: { pathname: "/", search: "", hostname: "example.test" },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    });
    vi.stubGlobal("navigator", { sendBeacon: beacon });
    // 600 four-byte characters: the JSON is well under 2048 characters and
    // well over the router's 2048-byte telemetry cap.
    expect(sendSiteEvent("cta_triggered", { cta: "\u{1F600}".repeat(600) })).toBe(false);
    expect(beacon).not.toHaveBeenCalled();
    expect(sendSiteEvent("cta_triggered", { cta: "join" })).toBe(true);
    expect(beacon).toHaveBeenCalledOnce();
  });
});
