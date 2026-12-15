import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-payment-app-handles", () => {
  test("core-guard-payment-app-handles", () => {
    { expect(findContactKinds("zelle: maya")).toContain("handle"); expect(findContactKinds("paypal: maya")).toContain("handle"); expect(findContactKinds("mastodon: maya")).toContain("handle"); expect(findContactKinds("youtube: maya")).toContain("handle"); }
    { expect(findContactKinds("ig: maya")).toContain("handle"); expect(findContactKinds("see you at the park")).toEqual([]); }
  });
});
