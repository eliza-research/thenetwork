import { describe, expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";

describe("gig scam application fee", () => {
  test("worker-paid fees/deposits are blocked, paid work is not", () => {
    expect(detectGigScam("pay an application fee to start")).toBe(true);
    expect(detectGigScam("equipment deposit required")).toBe(true);
    expect(detectGigScam("background-check fee required")).toBe(true);
    expect(detectGigScam("pay $30/hr for event staff")).toBe(false);
  });
});
