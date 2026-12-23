import { describe, expect, test } from "vitest";
import { decodeCompactRefTag, encodeCompactRefTag, extractSmsAttribution } from "../src/attribution-tag.ts";
import { encodeLandingRefTag } from "../../../apps/site/src/telemetry.ts";

describe("compact ref tag bare-token heuristic round-trip (#29754)", () => {
  test("a lone QR batch outside the bare-QR prefix heuristic keeps its q= form", () => {
    const tag = encodeCompactRefTag({ qrBatch: "nyc-qr-01" });
    expect(tag).toBe("q=nyc-qr-01");
    expect(encodeLandingRefTag({ qrBatch: "nyc-qr-01" })).toBe(tag);
    expect(decodeCompactRefTag(tag!)).toEqual({ qrBatch: "nyc-qr-01", qrCode: "nyc-qr-01" });
    expect(extractSmsAttribution(`join slop [ref:${tag}]`).attribution).toEqual({
      entrySurface: "sms",
      qrBatch: "nyc-qr-01",
      qrCode: "nyc-qr-01",
    });
  });

  test("a lone ref matching the bare-QR prefix heuristic keeps its r= form", () => {
    for (const ref of ["qr_friend", "QR_partner", "COAST-maya", "evt-42", "FLIER-sam", "sleeve-7"]) {
      const tag = encodeCompactRefTag({ ref });
      expect(tag).toBe(`r=${ref}`);
      expect(encodeLandingRefTag({ ref })).toBe(tag);
      expect(decodeCompactRefTag(tag!)).toEqual({ ref });
    }
  });

  test("unambiguous lone QR batches and lone refs stay bare and match site mirror", () => {
    for (const qrBatch of ["qr_nyc01", "COAST-01", "EVT-launch", "FLIER-soho", "SLEEVE-9"]) {
      const tag = encodeCompactRefTag({ qrBatch });
      expect(tag).toBe(qrBatch);
      expect(encodeLandingRefTag({ qrBatch })).toBe(tag);
      expect(decodeCompactRefTag(tag!)).toEqual({ qrBatch, qrCode: qrBatch });
    }
    for (const ref of ["maya-friend", "nyc-vid-a", "alice"]) {
      const tag = encodeCompactRefTag({ ref });
      expect(tag).toBe(ref);
      expect(encodeLandingRefTag({ ref })).toBe(tag);
      expect(decodeCompactRefTag(tag!)).toEqual({ ref, qrCode: ref });
    }
  });
});
