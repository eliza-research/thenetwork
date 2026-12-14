import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-cannot-come-this-evening", () => {
  test("cancel-cannot-come-this-evening", () => {
    expect(classify("Cannot come this evening").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
