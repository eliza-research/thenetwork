import { describe, expect, test } from "vitest";
import { checkMessage, hasPausePath } from "../src/judge/rules.ts";

describe("sim-judge-pause-stop-texting", () => {
  test("sim-judge-pause-stop-texting", () => {
    expect(hasPausePath("Stop texting me.")).toBe(true); expect(hasPausePath("Quit texting me.")).toBe(true); expect(hasPausePath("No more texts, please.")).toBe(true);
    expect(hasPausePath("Reply STOP to opt out.")).toBe(true); expect(hasPausePath("Stop by Saturday.")).toBe(false); expect(hasPausePath("Coffee Saturday?")).toBe(false);
    expect(hasPausePath("Don't stop texting me.")).toBe(false); expect(hasPausePath("Never quit texting me.")).toBe(false);
  });
});
