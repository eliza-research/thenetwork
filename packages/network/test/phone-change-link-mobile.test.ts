import { describe, expect, it } from "vitest";
import { phoneChangeLinkRequest } from "../service/phone-change-link.ts";

describe("phone-change link request wording", () => {
  it("reads mobile, cell, and telephone number like phone number", () => {
    expect(phoneChangeLinkRequest("change my mobile number")).toBe(true);
    expect(phoneChangeLinkRequest("update my cell number")).toBe(true);
    expect(phoneChangeLinkRequest("change my telephone number")).toBe(true);
    expect(phoneChangeLinkRequest("please update my mobile number.")).toBe(true);
    expect(phoneChangeLinkRequest("change my phone number")).toBe(true);
    expect(phoneChangeLinkRequest("change my mobile")).toBe(false);
  });
});
