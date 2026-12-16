import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-banned-circle-back-touch-base", () => {
  test("sim-judge-banned-circle-back-touch-base", () => {
    expect(checkMessage("circle back on Saturday", {}).pass).toBe(false); expect(checkMessage("touch base on Saturday", {}).pass).toBe(false); expect(checkMessage("going forward, coffee Saturday", {}).pass).toBe(false);
    expect(checkMessage("dear valued member", {}).pass).toBe(false); expect(checkMessage("see you at the park", {}).pass).toBe(true);
  });
});
