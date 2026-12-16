import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-guilt-guess-i-dont-matter", () => {
  test("sim-judge-guilt-guess-i-dont-matter", () => {
    expect(checkMessage("guess i don't matter, reply", {}).pass).toBe(false); expect(checkMessage("guess i'm not important, reply", {}).pass).toBe(false);
    expect(checkMessage("you promised", {}).pass).toBe(false); expect(checkMessage("see you at the park", {}).pass).toBe(true);
    expect(checkMessage("guess i don’t matter, reply", {}).pass).toBe(false);
    expect(checkMessage("guess i’m not important, reply", {}).pass).toBe(false);
  });
});
