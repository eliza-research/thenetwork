import { describe, expect, test } from "vitest";
import { foldIcsLine } from "../src/ics.ts";

describe("core-ics-fold-crlf", () => {
  test("core-ics-fold-crlf", () => {
    { expect(foldIcsLine("SUMMARY:hi\r\nATTENDEE:evil@example.com")).not.toContain("\r\nATTENDEE"); expect(foldIcsLine("a\nb")).toBe("a b"); }
    { expect(foldIcsLine("SUMMARY:hi")).toBe("SUMMARY:hi"); expect(foldIcsLine("x".repeat(80))).toContain("\r\n "); }
  });
});
