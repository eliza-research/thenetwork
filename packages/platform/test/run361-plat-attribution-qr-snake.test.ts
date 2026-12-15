import { describe, expect, test } from "vitest";
import { parseAttribution } from "../src/accounts.ts";

describe("plat-attribution-qr-snake", () => {
  test("plat-attribution-qr-snake", () => {
    const attr = parseAttribution({ qr_code: "poster1", entry_surface: "qr" });
    expect(attr).toEqual({ qrCode: "poster1", entrySurface: "qr" });
  });
});
