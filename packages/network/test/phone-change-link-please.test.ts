import { describe, expect, it } from "vitest";
import { phoneChangeLinkRequest } from "../service/phone-change-link.ts";

describe("phone-change link request courtesy tail", () => {
  it("reads a trailing please like a leading one", () => {
    expect(phoneChangeLinkRequest("change my number please")).toBe(true);
    expect(phoneChangeLinkRequest("change my number, please")).toBe(true);
    expect(phoneChangeLinkRequest("update my phone number please.")).toBe(true);
    expect(phoneChangeLinkRequest("please change my number")).toBe(true);
  });

  it("still refuses a number or another request after please", () => {
    expect(phoneChangeLinkRequest("change my number please to 212 555 0100")).toBe(false);
    expect(phoneChangeLinkRequest("change my name please")).toBe(false);
    expect(phoneChangeLinkRequest("change my numberplease")).toBe(false);
  });
});
