import { describe, expect, test } from "vitest";
import { slopProbeText } from "../src/packs/dating/copy.ts";

describe("slopProbeText blank activity/when", () => {
  test("blank slots fall back, real slots are kept", () => {
    expect(slopProbeText({ when: "  " }, " ")).toContain("go on a date with: a first date, soon.");
    expect(slopProbeText({ when: "Thursday" }, "coffee")).toContain("go on a date with: coffee, Thursday.");
  });
});
