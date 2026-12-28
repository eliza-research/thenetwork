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

  test("site and platform encoders agree for every bare-QR prefix, in both cases", () => {
    // BARE_QR_PREFIX_RE is duplicated in packages/platform/src/attribution-tag.ts and
    // apps/site/src/telemetry.ts; this matrix pins both copies to the same behavior so
    // they cannot drift. Every prefix, lower- and upper-case forms.
    const prefixes = ["qr_", "COAST-", "EVT-", "FLIER-", "SLEEVE-"];
    const tokens = prefixes.flatMap(prefix => [`${prefix.toLowerCase()}x1`, `${prefix.toUpperCase()}x1`]);
    for (const token of tokens) {
      // Unambiguous-bare shape: a lone QR batch with a listed prefix stays bare in both encoders.
      expect(encodeCompactRefTag({ qrBatch: token })).toBe(token);
      expect(encodeLandingRefTag({ qrBatch: token })).toBe(encodeCompactRefTag({ qrBatch: token }));
      // Ref-prefix shape: a lone ref with a listed prefix keeps its r= form in both encoders.
      expect(encodeCompactRefTag({ ref: token })).toBe(`r=${token}`);
      expect(encodeLandingRefTag({ ref: token })).toBe(encodeCompactRefTag({ ref: token }));
      // Structured shape: with a campaign attached, both encoders fall through to q=/r= identically.
      expect(encodeLandingRefTag({ qrBatch: token, utmCampaign: "launch" })).toBe(
        encodeCompactRefTag({ qrBatch: token, utmCampaign: "launch" }),
      );
      expect(encodeLandingRefTag({ ref: token, utmCampaign: "launch" })).toBe(
        encodeCompactRefTag({ ref: token, utmCampaign: "launch" }),
      );
      // mc shape: mcCode is platform-only (SiteAttribution has no mc field), so assert the
      // platform encoder never lets a prefixed code go bare once mc is present, and that the
      // structured tag round-trips; the site mirror agrees on the shared fields above.
      const qrMcTag = encodeCompactRefTag({ qrBatch: token, mcCode: "MC-7" });
      expect(qrMcTag).toBe(`q=${token};k=MC-7`);
      expect(decodeCompactRefTag(qrMcTag!)).toEqual({ qrBatch: token, qrCode: token, mcCode: "MC-7" });
      const refMcTag = encodeCompactRefTag({ ref: token, mcCode: "MC-7" });
      expect(refMcTag).toBe(`r=${token};k=MC-7`);
      expect(decodeCompactRefTag(refMcTag!)).toEqual({ ref: token, mcCode: "MC-7" });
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
