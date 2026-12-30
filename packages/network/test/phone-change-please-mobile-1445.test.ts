import { describe, expect, test } from "vitest";
import { phoneChangeLinkRequest } from "../service/phone-change-link.ts";

describe("phoneChangeLinkRequest", () => {
  test("a change asked with a courtesy tail, or for a mobile or cell, is still the request", () => {
    expect(phoneChangeLinkRequest("change my phone number please")).toBe(true);
    expect(phoneChangeLinkRequest("update my mobile number")).toBe(true);
    expect(phoneChangeLinkRequest("Change my cell number thanks!")).toBe(true);
    expect(phoneChangeLinkRequest("please change my number")).toBe(true);
  });
  test("a change with a destination number, or of something else, is still not the bare request", () => {
    expect(phoneChangeLinkRequest("change my number to 212 555 0100")).toBe(false);
    expect(phoneChangeLinkRequest("change my name please")).toBe(false);
    expect(phoneChangeLinkRequest("can you change the number of people")).toBe(false);
  });
});
