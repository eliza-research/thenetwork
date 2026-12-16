import { describe, expect, test } from "vitest";
import { hasPausePath } from "../src/judge/rules.ts";

describe("sim-pause-no-more-messages", () => {
  test("sim-pause-no-more-messages", () => {
    expect(hasPausePath("no more messages please")).toBe(true); expect(hasPausePath("stop texting me")).toBe(true); expect(hasPausePath("silence these texts")).toBe(true);
    expect(hasPausePath("reply STOP anytime")).toBe(true); expect(hasPausePath("see you Friday")).toBe(false);
  });
});
