import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-payment-profile-urls", () => {
  test("core-guard-payment-profile-urls", () => {
    { expect(findContactKinds("cash.app/$maya")).toContain("handle"); expect(findContactKinds("paypal.me/maya")).toContain("handle"); expect(findContactKinds("t.me/maya_climbs")).toContain("handle"); }
    { expect(findContactKinds("ig: maya")).toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]); }
  });
});
