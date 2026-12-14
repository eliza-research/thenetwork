import { describe, expect, test } from "vitest";
import { contactShaped } from "../src/apps/slop/relay.ts";

describe("contactShaped unicode digits", () => {
  test("fullwidth and Arabic-Indic digit runs are counted", () => {
    expect(contactShaped("call me at \uFF12\uFF11\uFF12 \uFF15\uFF15\uFF15 \uFF10\uFF11\uFF14\uFF17")).toBe(true);
    expect(contactShaped("call me at \u0662\u0661\u0662\u0665\u0665\u0665\u0660\u0661\u0664\u0667")).toBe(true);
    expect(contactShaped("call me at \u06F2\u06F1\u06F2\u06F5\u06F5\u06F5\u06F0\u06F1\u06F4\u06F7")).toBe(true);
  });

  test("short digit runs and plain text are still not contact-shaped", () => {
    expect(contactShaped("room \uFF11\uFF10\uFF12 at \uFF17")).toBe(false);
    expect(contactShaped("see you at seven on friday")).toBe(false);
    expect(contactShaped("call me at 212 555 0147")).toBe(true);
  });
});
