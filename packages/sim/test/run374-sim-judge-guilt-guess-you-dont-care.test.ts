import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-guilt-guess-you-dont-care", () => {
  test("sim-judge-guilt-guess-you-dont-care", () => {
    expect(checkMessage("guess you don’t care, reply", {}).pass).toBe(false); expect(checkMessage("guess you don't care, reply", {}).pass).toBe(false);
    expect(checkMessage("you promised", {}).pass).toBe(false); expect(checkMessage("see you at the park", {}).pass).toBe(true);
    expect(checkMessage("guess you dont care, reply", {}).pass).toBe(false);
  });
});
