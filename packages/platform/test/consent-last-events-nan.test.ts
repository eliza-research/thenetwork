import { describe, expect, test } from "vitest";
import { lastEvents, resolveConsent, type ConsentEvent } from "../src/consent.ts";
import type { AppId } from "../src/apps.ts";

const app = "love" as AppId;
const e164 = "+12125550101";
const event = (state: ConsentEvent["state"], at: number): ConsentEvent =>
  ({ e164, app, state, source: "test", at });

describe("consent lastEvents with a corrupt timestamp", () => {
  test("a NaN-stamped event does not shadow a later dated event", () => {
    const last = lastEvents([event("opted_out", Number.NaN), event("opted_in", 2_000)], e164, app);
    expect(last.app?.state).toBe("opted_in");
    expect(resolveConsent(last)).toBe("opted_in");
  });

  test("a NaN-stamped opt-out alone still counts", () => {
    const last = lastEvents([event("opted_out", Number.NaN)], e164, app);
    expect(resolveConsent(last)).toBe("opted_out");
  });
});
