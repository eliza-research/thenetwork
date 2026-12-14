import { describe, expect, test } from "vitest";
import { phoneChangeLinkRequest } from "../service/phone-change-link.ts";

describe("phoneChangeLinkRequest switch and replace", () => {
  test("switch and replace read like change and update", () => {
    expect(phoneChangeLinkRequest("change my phone number")).toBe(true);
    expect(phoneChangeLinkRequest("switch my phone number")).toBe(true);
    expect(phoneChangeLinkRequest("please replace my number")).toBe(true);
  });

  test("switching the handset or a refusal is not a number change", () => {
    expect(phoneChangeLinkRequest("switch my phone")).toBe(false);
    expect(phoneChangeLinkRequest("don't switch my phone number")).toBe(false);
  });
});
