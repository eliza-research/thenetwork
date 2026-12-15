import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-po-box", () => {
  test("core-guard-po-box", () => {
    { expect(findContactKinds("send it to PO Box 123 Brooklyn")).toContain("street_address"); expect(findContactKinds("P.O. Box 42")).toContain("street_address"); }
    { expect(findContactKinds("meet at the box office")).not.toContain("street_address"); expect(findContactKinds("123 Bedford Ave")).toContain("street_address"); }
  });
});
