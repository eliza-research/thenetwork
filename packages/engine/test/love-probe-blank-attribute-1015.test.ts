import { describe, expect, test } from "vitest";
import { loveProbeText } from "../src/packs/love/copy.ts";

describe("loveProbeText blank inserts", () => {
  test("a blank attribute and about leave no dangling phrase", () => {
    const text = loveProbeText({ when: "Saturday" }, "coffee", "   ", "  ");
    expect(text).toContain("coffee, Saturday. Want me to check");
    expect(text).not.toContain("They're into .");
    expect(text).not.toContain("They're .");
  });

  test("stated attribute and about still render, minus surrounding whitespace", () => {
    const text = loveProbeText({ when: "Saturday" }, "coffee", " chess. ", " a nurse ");
    expect(text).toContain("They're a nurse. They're into chess.");
  });
});
