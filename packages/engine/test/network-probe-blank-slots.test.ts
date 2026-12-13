import { describe, expect, test } from "vitest";
import { networkProbeText } from "../src/packs/network/copy.ts";
describe("networkProbeText blank slots", () => {
  test("blank slots fall back instead of printing empty gaps", () => {
    const text = networkProbeText({ lane: "social", kind: "intro", when: "  ", othersCount: 1, contributor: false, mutual: " " }, " ", "...", " ");
    expect(text).toContain("someone around a meetup, soon?");
    expect(text).not.toContain("They're into .");
    expect(text).not.toContain("near  ");
    const dated = networkProbeText({ lane: "romance", kind: "intro", when: "Friday.", othersCount: 1, contributor: false }, "board games.");
    expect(dated).toContain("date with, Friday.");
  });
});
