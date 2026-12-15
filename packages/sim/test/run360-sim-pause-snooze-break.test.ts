import { describe, expect, test } from "vitest";
import { hasPausePath } from "../src/judge/rules.ts";

describe("sim-pause-snooze-break", () => {
  test("sim-pause-snooze-break", () => {
    { expect(hasPausePath("snooze these texts anytime")).toBe(true); expect(hasPausePath("take a break from these messages")).toBe(true); expect(hasPausePath("hold off on messages whenever")).toBe(true); expect(hasPausePath("tell me to stop anytime")).toBe(true); }
    { expect(hasPausePath("reply STOP anytime")).toBe(true); expect(hasPausePath("see you Friday")).toBe(false); }
    { expect(hasPausePath("want me quiet for a while? just say so")).toBe(true); expect(hasPausePath("I'll be quiet for a while")).toBe(false); }
  });
});
