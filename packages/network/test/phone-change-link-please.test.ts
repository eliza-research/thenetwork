import { describe, expect, test } from "vitest";
import { phoneChangeLinkRequest } from "../service/phone-change-link.ts";

describe("phoneChangeLinkRequest", () => {
  test("please at the end is still a phone-change request", () => {
    expect(phoneChangeLinkRequest("change my phone number please")).toBe(true);
    expect(phoneChangeLinkRequest("update my number please.")).toBe(true);
    expect(phoneChangeLinkRequest("please change my phone number")).toBe(true);
    expect(phoneChangeLinkRequest("change my phone number")).toBe(true);
  });
  test("other requests are still not phone-change requests", () => {
    expect(phoneChangeLinkRequest("change my phone number please and email")).toBe(false);
    expect(phoneChangeLinkRequest("change my email please")).toBe(false);
    expect(phoneChangeLinkRequest("please change my email")).toBe(false);
  });
});
