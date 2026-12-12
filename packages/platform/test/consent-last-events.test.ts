import { describe, expect, test } from "vitest";
import { lastEvents, resolveConsent, type ConsentEvent } from "../src/consent.ts";

const ev = (app: ConsentEvent["app"], state: ConsentEvent["state"], at: number): ConsentEvent =>
  ({ e164: "+12125550101", app, state, source: "test", at });

describe("consent last events", () => {
  test("a NaN-timestamp opt-in does not stick over a later opt-out", () => {
    const last = lastEvents(
      [ev("ntwrk", "opted_in", NaN), ev("ntwrk", "opted_out", 200)],
      "+12125550101", "ntwrk");
    expect(last.app?.state).toBe("opted_out");
    expect(resolveConsent(last)).toBe("opted_out");
  });

  test("a global opt-out stands when either timestamp is corrupt", () => {
    expect(resolveConsent({
      app: ev("ntwrk", "opted_in", NaN), global: ev(null, "opted_out", 100),
    })).toBe("opted_out");
  });

  test("normal newer-wins ordering is unchanged", () => {
    const last = lastEvents(
      [ev("ntwrk", "opted_out", 100), ev("ntwrk", "opted_in", 200)],
      "+12125550101", "ntwrk");
    expect(resolveConsent(last)).toBe("opted_in");
  });
});
