import { expect, test } from "vitest";
import { isAllowedInternalBrowserUrl } from "../src/browser-agent.ts";

test("about:blank is allowed whatever case the scheme is written in", () => {
  expect(isAllowedInternalBrowserUrl("about:blank")).toBe(true);
  expect(isAllowedInternalBrowserUrl("ABOUT:BLANK")).toBe(true);
  expect(isAllowedInternalBrowserUrl("About:Blank")).toBe(true);
  expect(isAllowedInternalBrowserUrl("https://example.com/")).toBe(false);
});
