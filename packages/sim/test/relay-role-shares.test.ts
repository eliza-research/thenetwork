import { describe, expect, test } from "vitest";
import { relayRole } from "../src/apps/slop/relay.ts";
import type { SlopPersona } from "../src/apps/slop/persona.ts";

const persona = { id: "m1", hidden: { adversary: undefined, isMinor: false } } as unknown as SlopPersona;

describe("relayRole shares", () => {
  test("impossible shares refuse instead of silently reading as honest", () => {
    expect(() => relayRole(persona, { contactFisher: NaN, ratingProber: 0.03 })).toThrow(RangeError);
    expect(() => relayRole(persona, { contactFisher: 0.03, ratingProber: Infinity })).toThrow(RangeError);
    expect(() => relayRole(persona, { contactFisher: -0.1, ratingProber: 0.03 })).toThrow(RangeError);
    expect(() => relayRole(persona, { contactFisher: 0.8, ratingProber: 0.8 })).toThrow(RangeError);
  });

  test("plain shares assign exactly as before", () => {
    expect(relayRole(persona, { contactFisher: 0, ratingProber: 0 })).toBe("honest");
    expect(relayRole(persona, { contactFisher: 1, ratingProber: 0 })).toBe("contact_fisher");
    expect(relayRole(persona, { contactFisher: 0, ratingProber: 1 })).toBe("rating_prober");
    expect(["honest", "contact_fisher", "rating_prober"]).toContain(relayRole(persona));
  });
});
