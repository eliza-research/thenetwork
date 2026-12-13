import { describe, expect, test } from "vitest";
import { slopProbeMessage } from "../src/packs/dating/copy.ts";

describe("slopProbeMessage blank photo id", () => {
  test("blank ids attach nothing and add no photo line", () => {
    const blank = slopProbeMessage({ text: "Hi. Want me to check if they're up for it?" }, [{ id: "  " }]);
    expect(blank.photos).toEqual([]);
    expect(blank.text).not.toContain("attached a photo");
    const real = slopProbeMessage({ text: "Hi. Want me to check if they're up for it?" }, [{ id: "photo-1" }]);
    expect(real.photos).toEqual(["photo-1"]);
    expect(real.text).toContain("attached a photo");
  });
});
