import { describe, expect, test } from "vitest";
import { contactShaped } from "../src/apps/slop/relay.ts";

describe("sim-contact-shaped-o-digit", () => {
  test("sim-contact-shaped-o-digit", () => {
    expect(contactShaped("order o123456 shipped")).toBe(false);
    expect(contactShaped("two one two five five five zero one nine eight")).toBe(true);
  });
});
