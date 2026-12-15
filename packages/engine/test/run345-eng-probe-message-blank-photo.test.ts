import { describe, expect, test } from "vitest";
import { slopProbeMessage } from "../src/packs/dating/copy.ts";

describe("eng-probe-message-blank-photo", () => {
  test("eng-probe-message-blank-photo", () => {
    expect(slopProbeMessage({ text: "Hi. Want me to check?" }, [{ id: "  " }])).toEqual({ text: "Hi. Want me to check?", photos: [] });
    expect(slopProbeMessage({ text: "Hi. Want me to check?" }, [{ id: " ph1 " }]).photos).toEqual(["ph1"]);
    expect(slopProbeMessage({ text: "Hi. Want me to check?" }, [{ id: "ph1" }]).text).toContain("attached a photo");
  });
});
