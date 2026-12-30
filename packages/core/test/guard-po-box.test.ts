import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";
import { maskPii } from "../src/pii.ts";

describe("leak guard PO Box addresses", () => {
  test.each([
    "send it to P.O. Box 1234, Brooklyn, NY 11201",
    "my mailing address is PO Box 98765",
    "Post Office Box 1234",
    "P O Box 1234",
    "PO Box #1234",
    "P.O.Box 1234",
    "POBox 1234",
    "post-office box 1234",
    "PO Box1234",
    "P.O. Box-1234",
  ])("withholds %s", (text) => {
    expect(findLeaks(text)).toContain("contact:street_address");
    expect(maskPii(text)).not.toMatch(/box\s*[#-]*\s*\d+/i);
  });

  test.each([
    "the post office opens at 9",
    "put it in box 1234",
  ])("keeps clean prose: %s", (text) => {
    expect(findLeaks(text)).toEqual([]);
  });
});
