import { describe, expect, test } from "vitest";
import { phoneChangeLinkRequest } from "../service/phone-change-link.ts";

describe("phone change courtesy", () => {
  test("please and thanks after the request keep it", () => {
    expect(phoneChangeLinkRequest("change my phone number please")).toBe(true);
    expect(phoneChangeLinkRequest("update my number, thanks")).toBe(true);
    expect(phoneChangeLinkRequest("please change my number")).toBe(true);
    expect(phoneChangeLinkRequest("change my phone number tomorrow")).toBe(false);
  });
});
