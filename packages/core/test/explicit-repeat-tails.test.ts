import { describe, expect, test } from "vitest";
import { explicitRepeatRequest } from "../src/replies.ts";

describe("explicitRepeatRequest time and courtesy tails", () => {
  test("a stated next time or a please still reads as a repeat request", () => {
    for (const reply of [
      "let's do it again next week",
      "I'd love to meet again please",
      "let's hang out again tomorrow",
      "let's do it again this weekend",
      "let's meet again next week please",
      "let's do it again soon",
    ]) expect(explicitRepeatRequest(reply), reply).toBe(true);
  });

  test("a refusal or a bare thanks still does not", () => {
    for (const reply of [
      "I don't want to meet again next week",
      "I never want to meet again please",
      "thanks again next week",
    ]) expect(explicitRepeatRequest(reply), reply).toBe(false);
  });
});
