import { describe, expect, test } from "vitest";
import { consentOf } from "../src/classify.ts";
describe("consentOf be there", () => {
  test("case", () => {
    expect(consentOf("I'll be there")).toEqual({ answer: "yes", why: "affirm" });
    expect(consentOf("see you there")).toEqual({ answer: "yes", why: "affirm" });
    expect(consentOf("maybe I'll be there").answer).toBe("unclear");
    expect(consentOf("I won't be there").answer).toBe("no");
  });
});
