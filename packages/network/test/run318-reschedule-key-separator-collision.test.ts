import { describe, expect, test } from "vitest";
import { rescheduleOfferKey, rescheduleUpdateKey } from "../src/rescheduling.ts";

describe("reschedule-key-separator-collision", () => {
  test("reschedule-key-separator-collision", () => {
    expect(rescheduleUpdateKey("a:r2:b", 3, "m1")).not.toBe(rescheduleUpdateKey("a", 2, "b:r3:m1"));
    expect(rescheduleOfferKey({ ref: "a:b" } as never, "m1")).not.toBe(rescheduleOfferKey({ ref: "a" } as never, "b:m1"));
    expect(rescheduleUpdateKey("opp", 2, "m1")).toBe(rescheduleUpdateKey("opp", 2, "m1"));
  });
});
