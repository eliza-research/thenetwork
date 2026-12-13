import { describe, expect, test } from "vitest";
import { consentOf } from "../src/classify.ts";

describe("consent sleep on it", () => {
  test("sleep on it is hedged, not a plain unclear", () => {
    expect(consentOf("Let me sleep on it")).toEqual({ answer: "unclear", why: "hedged" });
    expect(consentOf("Let me think")).toEqual({ answer: "unclear", why: "hedged" });
  });
});
