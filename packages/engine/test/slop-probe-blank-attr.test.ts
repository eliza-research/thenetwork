import { describe, expect, test } from "vitest";
import { slopProbeText } from "../src/packs/dating/copy.ts";

describe("slopProbeText blank attribute", () => {
  test("blank attribute and about are omitted", () => {
    const blank = slopProbeText({ when: "Saturday" }, "coffee", "   ", " . ");
    expect(blank).not.toContain("They're into .");
    expect(blank).not.toContain("They're .");
    expect(slopProbeText({ when: "Saturday" }, "coffee", "hiking")).toContain("They're into hiking.");
  });
});
