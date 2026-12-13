import { describe, expect, test } from "vitest";
import { phoneChangeLinkRequest } from "../service/phone-change-link.ts";

describe("phone change want or need", () => {
  test("a first-person want/need phrasing still asks for the link", () => {
    expect(phoneChangeLinkRequest("I want to change my number")).toBe(true);
    expect(phoneChangeLinkRequest("i need to update my phone number")).toBe(true);
    expect(phoneChangeLinkRequest("change my number")).toBe(true);
    expect(phoneChangeLinkRequest("I want to keep my number")).toBe(false);
  });
});
