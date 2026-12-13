import { describe, expect, test } from "vitest";
import { isSoftDeclineText, stripQuotedInboundText } from "../src/inbound-classifier.ts";

describe("inbound pass and footers", () => {
  test("pass forms decline and device footers strip", () => {
    expect(isSoftDeclineText("I'll have to pass on this")).toBe(true);
    expect(isSoftDeclineText("count me out")).toBe(true);
    expect(isSoftDeclineText("sounds great, count me in")).toBe(false);
    expect(stripQuotedInboundText("No thanks\nSent from my Samsung Galaxy")).toBe("No thanks");
    expect(stripQuotedInboundText("Sounds good\nSent from Yahoo Mail for Android")).toBe("Sounds good");
  });
});
