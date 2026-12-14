import { describe, expect, test } from "vitest";
import { capitalWiring } from "../src/capital.ts";

describe("net-capital-counts-proto-type", () => {
  test("net-capital-counts-proto-type", () => {
    const wiring = capitalWiring({ record: () => {} } as never); wiring.onLedger({ type: "__proto__", id: "e1" } as never); expect(Object.hasOwn(wiring.counts, "__proto__")).toBe(true); expect(wiring.counts["__proto__"]).toBe(1);
    const wiring2 = capitalWiring({ record: () => {} } as never); wiring2.onLedger({ type: "vouch", id: "e2" } as never); expect(wiring2.counts.vouch).toBe(1);
  });
});
