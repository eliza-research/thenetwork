import { describe, expect, test } from "vitest";
import { isAllowedInternalBrowserUrl } from "../src/browser-agent.ts";

describe("isAllowedInternalBrowserUrl scheme casing", () => {
  test("about:blank and blob: are recognised capitalised", () => {
    expect(isAllowedInternalBrowserUrl("ABOUT:BLANK")).toBe(true);
    expect(isAllowedInternalBrowserUrl("About:Blank")).toBe(true);
    expect(isAllowedInternalBrowserUrl("BLOB:http://localhost:4900/abc")).toBe(true);
    expect(isAllowedInternalBrowserUrl("DATA:IMAGE/PNG;base64,iVBORw0KGgo=")).toBe(true);
  });

  test("external targets stay refused in any casing", () => {
    expect(isAllowedInternalBrowserUrl("BLOB:https://evil.example/abc")).toBe(false);
    expect(isAllowedInternalBrowserUrl("blob:http://localhost.evil.com/abc")).toBe(false);
    expect(isAllowedInternalBrowserUrl("https://evil.example/")).toBe(false);
    expect(isAllowedInternalBrowserUrl("about:blank")).toBe(true);
  });
});
