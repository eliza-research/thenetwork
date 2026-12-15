import { describe, expect, test } from "vitest";
import { Notifier, deliveryIdFor } from "../src/scheduler.ts";

describe("notify-deliveryid-padded-person", () => {
  test("notify-deliveryid-padded-person", () => {
    { expect(deliveryIdFor(" p1 ", ["inb_1"])).toBe(deliveryIdFor("p1", ["inb_1"])); }
    { expect(deliveryIdFor("p2", ["inb_1"])).not.toBe(deliveryIdFor("p1", ["inb_1"])); }
  });
});
