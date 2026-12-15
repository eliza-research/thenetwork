import { describe, expect, test } from "vitest";
import { checkMessage, countQuestions } from "../src/judge/rules.ts";

describe("sim-judge-count-questions-single-quote", () => {
  test("sim-judge-count-questions-single-quote", () => {
    expect(countQuestions("She asked \u2018ready?\u2019 and I said yes. Sound good?")).toBe(1); expect(countQuestions("He said \u2018why?\u2019 twice.")).toBe(0); expect(checkMessage("She asked \u2018ready?\u2019 Sound good?").pass).toBe(true);
    expect(countQuestions("Ready? Sure?")).toBe(2); expect(countQuestions("don\u2019t worry, ready?")).toBe(1);
    expect(countQuestions("She asked 'don't go?' Sound good?")).toBe(1); expect(countQuestions("She asked \u2018don\u2019t go?\u2019 Sound good?")).toBe(1); expect(countQuestions("don't worry, ready?")).toBe(1);
  });
});
