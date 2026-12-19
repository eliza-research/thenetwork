import { describe, expect, test } from "vitest";
import { paraphrase } from "../harness/paraphrase.ts";

describe("paraphrase yes/no", () => {
  test("a caveat after a yes or no phrase is not dropped", () => {
    expect(paraphrase("p1", "Yes, I'd like that! But not Thursday, and no bars please."))
      .toBe("Yes, I'd like that! But not Thursday, and no bars please.");
    expect(paraphrase("p1", "No thanks, not right now. Ask me again in June though."))
      .toBe("No thanks, not right now. Ask me again in June though.");
  });

  test("a bare yes or no phrase is still paraphrased", () => {
    expect(paraphrase("p1", "Yes, I'd like that!")).not.toBe("Yes, I'd like that!");
    expect(paraphrase("p1", "No thanks, not right now.")).not.toBe("No thanks, not right now.");
  });
});
