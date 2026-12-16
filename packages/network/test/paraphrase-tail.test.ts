import { describe, expect, test } from "vitest";
import { paraphrase } from "../harness/paraphrase.ts";

describe("paraphrase yes/no tails", () => {
  test("a yes with a tail keeps the tail", () => {
    expect(paraphrase("p1", "Yes, I'd like that! Saturday works for me."))
      .toBe("Yes, I'd like that! Saturday works for me.");
  });

  test("a no with a tail keeps the tail", () => {
    expect(paraphrase("p1", "No thanks, not right now. Ask me next month."))
      .toBe("No thanks, not right now. Ask me next month.");
  });

  test("a bare canned yes is still paraphrased", () => {
    expect(paraphrase("p1", "Yes, I'd like that!")).not.toBe("Yes, I'd like that!");
  });

  test("a bare canned no is still paraphrased", () => {
    expect(paraphrase("p1", "No thanks, not right now.")).not.toBe("No thanks, not right now.");
  });
});
