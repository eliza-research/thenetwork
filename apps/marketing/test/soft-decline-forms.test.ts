import { describe, expect, test } from "vitest";
import { isSoftDeclineText } from "../src/inbound-classifier.ts";

describe("isSoftDeclineText common forms", () => {
  test("wrong number / not for me / I'll pass decline", () => {
    expect(isSoftDeclineText("wrong number")).toBe(true);
    expect(isSoftDeclineText("not for me, thanks")).toBe(true);
    expect(isSoftDeclineText("I'll pass")).toBe(true);
    expect(isSoftDeclineText("not interested")).toBe(true);
    expect(isSoftDeclineText("sounds great, tell me more")).toBe(false);
  });
});
