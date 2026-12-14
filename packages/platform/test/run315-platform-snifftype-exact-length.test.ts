import { describe, expect, test } from "vitest";
import { sniffType } from "../src/photos.ts";

describe("platform-snifftype-exact-length", () => {
  test("platform-snifftype-exact-length", () => {
    expect(sniffType(Uint8Array.of(0xff, 0xd8, 0xff))).toBe("image/jpeg");
    expect(sniffType(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe("image/png");
  });
});
