import { describe, expect, test } from "vitest";
import { LOVE_PROBE_PHOTO_LINE, loveProbeMessage } from "../src/packs/love/copy.ts";

const probe = { text: "There's someone you might like. Want me to check if they're up for it?" };

describe("loveProbeMessage blank photo ids", () => {
  test("a blank photo id leaves the probe unchanged", () => {
    const out = loveProbeMessage(probe, [{ id: "" }]);
    expect(out.photos).toEqual([]);
    expect(out.text).toBe(probe.text);
    expect(out.text).not.toContain(LOVE_PROBE_PHOTO_LINE);
  });

  test("a blank first entry does not hide a usable photo", () => {
    const out = loveProbeMessage(probe, [{ id: "  " }, { id: "ph_1" }]);
    expect(out.photos).toEqual(["ph_1"]);
    expect(out.text).toContain(LOVE_PROBE_PHOTO_LINE);
  });
});
