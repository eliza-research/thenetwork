import { describe, expect, test } from "vitest";
import { decodeCompactRefTag, encodeCompactRefTag } from "../src/attribution-tag.ts";

describe("compact ref tag bare-token round-trip", () => {
  test("a QR batch the bare heuristic would read as a ref keeps the q= form", () => {
    expect(encodeCompactRefTag({ qrBatch: "nyc-qr-01" })).toBe("q=nyc-qr-01");
    expect(decodeCompactRefTag(encodeCompactRefTag({ qrBatch: "nyc-qr-01" })!)).toEqual({
      qrCode: "nyc-qr-01",
      qrBatch: "nyc-qr-01",
    });
    expect(decodeCompactRefTag(encodeCompactRefTag({ qrCode: "nyc-vid-a" })!)).toMatchObject({
      qrCode: "nyc-vid-a",
    });
    expect(decodeCompactRefTag(encodeCompactRefTag({ qrCode: "nyc-vid-a" })!)?.ref).toBeUndefined();
  });

  test("a ref the bare heuristic would read as a QR batch keeps the r= form", () => {
    for (const ref of ["qr_friend", "COAST-partner", "EVT-host", "FLIER-crew", "SLEEVE-pal"]) {
      expect(encodeCompactRefTag({ ref })).toBe(`r=${ref}`);
      expect(decodeCompactRefTag(encodeCompactRefTag({ ref })!)).toEqual({ ref });
    }
  });

  test("unambiguous single codes stay bare", () => {
    expect(encodeCompactRefTag({ qrBatch: "qr_nyc01" })).toBe("qr_nyc01");
    expect(decodeCompactRefTag("qr_nyc01")).toEqual({ qrCode: "qr_nyc01", qrBatch: "qr_nyc01" });
    expect(encodeCompactRefTag({ ref: "maya-friend" })).toBe("maya-friend");
    expect(decodeCompactRefTag("maya-friend")?.ref).toBe("maya-friend");
  });
});
