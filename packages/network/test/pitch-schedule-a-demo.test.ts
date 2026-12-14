import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-schedule-a-demo", () => {
  test("pitch-schedule-a-demo", () => {
    expect(isPitchSlapMessage("Schedule a demo")).toBe(true);
    expect(isPitchSlapMessage("Book a discovery call")).toBe(true);
  });
});
