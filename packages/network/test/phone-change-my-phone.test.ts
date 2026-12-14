import { describe, expect, test } from "vitest";
import { phoneChangeLinkRequest } from "../service/phone-change-link.ts";

describe("phoneChangeLinkRequest my phone", () => {
  test("change or update my phone reads like change my phone number", () => {
    expect(phoneChangeLinkRequest("change my phone number")).toBe(true);
    expect(phoneChangeLinkRequest("change my phone")).toBe(true);
    expect(phoneChangeLinkRequest("please update my phone.")).toBe(true);
  });

  test("someone else's phone or a phone thing is not the request", () => {
    expect(phoneChangeLinkRequest("change his phone")).toBe(false);
    expect(phoneChangeLinkRequest("change my phone case")).toBe(false);
    expect(phoneChangeLinkRequest("change phone")).toBe(false);
  });
});
