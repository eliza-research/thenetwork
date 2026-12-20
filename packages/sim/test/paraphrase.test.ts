import { describe, expect, test } from "vitest";
import { paraphrase } from "../harness/paraphrase.ts";

describe("paraphrase arm", () => {
  test("a styled suffix after a yes or no sentence is kept, not swallowed", () => {
    const yes = paraphrase("persona-1", "Yes, I'd like that! Thank you!");
    expect(yes.endsWith(" Thank you!")).toBe(true);
    expect(yes).not.toContain("I'd like that");
    const no = paraphrase("persona-1", "No thanks, not right now. 😕");
    expect(no.endsWith(" 😕")).toBe(true);
    expect(no).not.toContain("not right now");
  });

  test("a bare yes or no sentence still paraphrases to a bare sentence", () => {
    const yes = paraphrase("persona-1", "Yes, I'd like that!");
    expect(yes).not.toContain("I'd like that");
    expect(yes).not.toContain("Thank you");
    const no = paraphrase("persona-1", "I'll pass for now.");
    expect(no).not.toContain("I'll pass for now");
  });
});
