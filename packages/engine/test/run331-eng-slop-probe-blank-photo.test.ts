import { describe, expect, test } from "vitest";
import { slopProbeMessage } from "../src/packs/dating/copy.ts";

describe("eng-slop-probe-blank-photo", () => {
  test("eng-slop-probe-blank-photo", () => {
    expect(slopProbeMessage({ text: "Hi. Want me to check?" }, [{ id: " " }])).toEqual({ text: "Hi. Want me to check?", photos: [] });
    const made = slopProbeMessage({ text: "Hi. Want me to check?" }, [{ id: " " }, { id: " photo-1 " }]); expect(made.photos).toEqual(["photo-1"]); expect(made.text).toContain("attached a photo");
  });
});
