import { describe, expect, test } from "vitest";
import { minorSignOf } from "../src/classify.ts";

describe("minor signs beside a teacher or coach mention", () => {
  test("a possessive teacher or coach does not cancel the sender's own minor sign", () => {
    expect(minorSignOf("i have so much homework from my teacher")).toBe(true);
    expect(minorSignOf("i'm grounded and my coach benched me")).toBe(true);
    expect(minorSignOf("my tutor gave me so much homework, i have homework tonight")).toBe(true);
  });

  test("an adult stating their own school role is still not a minor sign", () => {
    expect(minorSignOf("i teach high school and i have homework to grade")).toBe(false);
    expect(minorSignOf("i'm a teacher and i have homework to grade tonight")).toBe(false);
    expect(minorSignOf("as a coach, i have homework for my team")).toBe(false);
    expect(minorSignOf("my students have homework tonight")).toBe(false);
    expect(minorSignOf("i am a high school teacher and i have homework to grade")).toBe(false);
    expect(minorSignOf("as a high school coach, i have homework for my team")).toBe(false);
    expect(minorSignOf("i'm a middle school tutor and i have homework to grade")).toBe(false);
  });
});
