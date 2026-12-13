import { describe, expect, test } from "vitest";
import { isSoftDeclineText } from "../src/inbound-classifier.ts";

describe("soft decline thing/pass", () => {
  test("not my thing and hard pass decline", () => {
    expect(isSoftDeclineText("not my thing")).toBe(true);
    expect(isSoftDeclineText("hard pass")).toBe(true);
    expect(isSoftDeclineText("sounds great, tell me more")).toBe(false);
  });
});
