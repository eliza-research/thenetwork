import { describe, expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";

describe("gig scam training fee", () => {
  test("pay-a-fee forms flag", () => {
    expect(detectGigScam("pay a training fee to start, we reimburse later")).toBe(true);
    expect(detectGigScam("send a registration fee first")).toBe(true);
    expect(detectGigScam("training provided, paid weekly")).toBe(false);
  });
});
