import { describe, expect, it } from "vitest";
import { buttonPageButtons } from "../src/links.ts";
describe("buttonPageButtons duplicates", () => {
  it("shows each assistant once", () => {
    const buttons = buttonPageButtons("T-234567", ["claude", "claude", "grok", "claude"]);
    expect(buttons.map(b => b.label)).toEqual(["Open in Claude", "Open in Grok"]);
  });
});
