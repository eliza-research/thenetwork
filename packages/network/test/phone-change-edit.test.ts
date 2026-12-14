import { describe, expect, test } from "vitest";
import { phoneChangeLinkRequest } from "../service/phone-change-link.ts";

describe("phoneChangeLinkRequest edit", () => {
  test("edit gets the phone-change link like change and update", () => {
    expect(phoneChangeLinkRequest("change my phone number")).toBe(true);
    expect(phoneChangeLinkRequest("edit my phone number")).toBe(true);
    expect(phoneChangeLinkRequest("please edit my number")).toBe(true);
  });

  test("editing something else or a refusal is not the request", () => {
    expect(phoneChangeLinkRequest("edit my phone")).toBe(false);
    expect(phoneChangeLinkRequest("don't edit my phone number")).toBe(false);
  });
});
