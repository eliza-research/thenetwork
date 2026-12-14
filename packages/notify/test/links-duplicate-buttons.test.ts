import { describe, expect, test } from "vitest";
import { buttonPageButtons, buttonPageLink } from "../src/links.ts";
describe("button page links", () => {
  test("the same assistant twice is one button", () => {
    const buttons = buttonPageButtons("T-234567", ["claude", "claude", "chatgpt"]);
    expect(buttons.map(b => b.label)).toEqual(["Open in Claude", "Open in ChatGPT"]);
  });
  test("a base with repeated trailing slashes joins with one slash", () => {
    expect(buttonPageLink("T-234567", "https://ntwrk.party///")).toBe("https://ntwrk.party/t/T-234567");
  });
});
