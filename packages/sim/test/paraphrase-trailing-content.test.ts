import { describe, expect, test } from "vitest";
import { paraphrase } from "../harness/paraphrase.ts";

describe("paraphrase yes/no replies with more after them", () => {
  test("a yes with a condition after it keeps the condition", () => {
    expect(paraphrase("p1", "Yes, I'd like that! But only on weekends.")).toBe("Yes, I'd like that! But only on weekends.");
    expect(paraphrase("p1", "Sure, sounds good. Can we do Saturday instead?")).toBe("Sure, sounds good. Can we do Saturday instead?");
  });

  test("a no with a reason after it keeps the reason", () => {
    expect(paraphrase("p1", "Not this week, thanks. Ask me again in June.")).toBe("Not this week, thanks. Ask me again in June.");
  });

  test("a bare yes or no still paraphrases", () => {
    expect(paraphrase("p1", "Yes, I'd like that!")).not.toBe("Yes, I'd like that!");
    expect(paraphrase("p1", "Not this week, thanks.")).not.toBe("Not this week, thanks.");
  });
});
