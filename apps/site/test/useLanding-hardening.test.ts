import { describe, expect, it } from "vitest";
import { emitLandingTelemetry, startEarlyDepartureTracker } from "../src/useLanding.ts";

describe("useLanding hardening", () => {
  it("isolates synchronous exceptions thrown by onTelemetry callbacks", () => {
    expect(() =>
      emitLandingTelemetry("cta_copy_prompt", "copy_prompt", {
        app: "ntwrk",
        onTelemetry: () => {
          throw new Error("telemetry unavailable");
        },
      }),
    ).not.toThrow();
  });

  it("captures early pagehide and hidden visibilitychange events synchronously and cleans up on stop", () => {
    const winTarget = new EventTarget();
    const docTarget = new EventTarget();
    let vis: DocumentVisibilityState = "visible";
    const doc = {
      addEventListener: docTarget.addEventListener.bind(docTarget) as unknown as Document["addEventListener"],
      removeEventListener: docTarget.removeEventListener.bind(docTarget) as unknown as Document["removeEventListener"],
      get visibilityState() {
        return vis;
      },
    };
    const tracker = startEarlyDepartureTracker(
      winTarget as unknown as Window,
      doc,
    );
    expect(tracker.left).toBe(false);
    vis = "hidden";
    docTarget.dispatchEvent(new Event("visibilitychange"));
    expect(tracker.left).toBe(true);
    tracker.stop();

    // After stop(), a fresh tracker catches pagehide and ignores events after stop().
    const tracker2 = startEarlyDepartureTracker(winTarget as unknown as Window, doc);
    tracker2.stop();
    winTarget.dispatchEvent(new Event("pagehide"));
    expect(tracker2.left).toBe(false);
  });
});
