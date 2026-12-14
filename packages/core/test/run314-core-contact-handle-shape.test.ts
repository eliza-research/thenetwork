import { describe, expect, test } from "vitest";
import { normalizeContactValue } from "../src/pacing/compliance.ts";

describe("core-contact-handle-shape", () => {
  test("core-contact-handle-shape", () => {
    expect(normalizeContactValue("handle", "@maya climbs")).toBeNull();
    expect(normalizeContactValue("handle", "@maya.climbs", "instagram")).toBe("instagram:maya.climbs");
  });
});
