import { expect, test } from "vitest";
import { explicitBookingCancellation } from "../src/network.ts";

test("a booking cancellation naming an impossible calendar date needs the exact start", () => {
  expect(explicitBookingCancellation("Cancel my meeting on 2026-02-31 at 10:00")).toEqual({ needsExactStart: true });
  expect(explicitBookingCancellation("I can't make it to my meeting on 2026-04-31 at 10:00")).toEqual({ needsExactStart: true });
  expect(explicitBookingCancellation("Cancel my meeting on 2026-13-01 at 10:00")).toEqual({ needsExactStart: true });
});

test("a booking cancellation naming a real calendar date keeps that start", () => {
  expect(explicitBookingCancellation("Cancel my meeting on 2028-02-29 at 10:00")).toEqual({ localStart: "2028-02-29 10:00" });
  expect(explicitBookingCancellation("Cancel my meeting")).toEqual({});
});
