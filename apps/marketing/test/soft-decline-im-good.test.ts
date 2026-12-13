import { describe, expect, test } from "vitest";
import { isSoftDeclineText } from "../src/inbound-classifier.ts";

describe("soft decline im good", () => {
  test("im-good and all-set forms decline", () => {
    expect(isSoftDeclineText("I'm good, thanks")).toBe(true);
    expect(isSoftDeclineText("all set, thanks")).toBe(true);
    expect(isSoftDeclineText("sounds great, tell me more")).toBe(false);
  });
});
