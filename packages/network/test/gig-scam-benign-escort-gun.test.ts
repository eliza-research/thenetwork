import { expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";

test("benign escort and gun collocations are not gig scams", () => {
  expect(detectGigScam("need event staff to escort guests to their seats, $25/hr")).toBe(false);
  expect(detectGigScam("escort vehicle driver for an oversize load, $300/day")).toBe(false);
  expect(detectGigScam("craft assistant, hot glue gun provided, $20/hr")).toBe(false);
  expect(detectGigScam("water gun party staff needed Saturday, $25/hr")).toBe(false);
  expect(detectGigScam("prop weapons for a film shoot, $150/day")).toBe(false);
});

test("escort services and real weapons still screen as gig scams", () => {
  expect(detectGigScam("escort wanted, $200/hr")).toBe(true);
  expect(detectGigScam("escort services, discreet clients")).toBe(true);
  expect(detectGigScam("need someone to escort clients to dinner, $200/hr")).toBe(true);
  expect(detectGigScam("escort guests to a hotel room, $200/hr")).toBe(true);
  expect(detectGigScam("gun for sale, cash only")).toBe(true);
  expect(detectGigScam("firearms instructor wanted")).toBe(true);
  expect(detectGigScam("weapons dealer assistant")).toBe(true);
});
