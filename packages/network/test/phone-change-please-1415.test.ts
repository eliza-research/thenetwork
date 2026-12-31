import { describe, expect, test } from "vitest";
import { phoneChangeLinkRequest } from "../service/phone-change-link.ts";

describe("phoneChangeLinkRequest", () => {
  test("a trailing please reads like the please-first form", () => {
    expect(phoneChangeLinkRequest("please change my phone number")).toBe(true);
    expect(phoneChangeLinkRequest("change my phone number please")).toBe(true);
    expect(phoneChangeLinkRequest("update my number please.")).toBe(true);
  });
  test("other requests still do not read as the command", () => {
    expect(phoneChangeLinkRequest("change my address please")).toBe(false);
    expect(phoneChangeLinkRequest("change my phone number please please")).toBe(false);
  });
});
