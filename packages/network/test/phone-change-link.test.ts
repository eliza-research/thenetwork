import { describe, expect, test } from "vitest";
import { phoneChangeLinkRequest } from "../service/phone-change-link.ts";

describe("phoneChangeLinkRequest", () => {
  test("a mobile or cell number asks for the phone-change link like a phone number", () => {
    expect(phoneChangeLinkRequest("change my phone number")).toBe(true);
    expect(phoneChangeLinkRequest("change my mobile number")).toBe(true);
    expect(phoneChangeLinkRequest("change my cell number")).toBe(true);
    expect(phoneChangeLinkRequest("update my cellphone number")).toBe(true);
    expect(phoneChangeLinkRequest("please change my mobile number.")).toBe(true);
  });

  test("other numbers do not ask for the phone-change link", () => {
    expect(phoneChangeLinkRequest("change my house number")).toBe(false);
    expect(phoneChangeLinkRequest("change my mobile")).toBe(false);
    expect(phoneChangeLinkRequest("do not change my mobile number")).toBe(false);
  });
});
