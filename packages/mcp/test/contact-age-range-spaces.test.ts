import { describe, expect, it } from "vitest";
import { contactOrCode } from "../src/tools.ts";

describe("contactOrCode age ranges", () => {
  it("allows an age range written with spaces around the hyphen", () => {
    expect(contactOrCode("looking for ages 28 - 35 nearby")).toBe(false);
    expect(contactOrCode("ages 28-35 nearby")).toBe(false);
  });
  it("still blocks out-of-bounds ranges and standalone codes", () => {
    expect(contactOrCode("ages 35 - 28 nearby")).toBe(true);
    expect(contactOrCode("ages 28 - 121 nearby")).toBe(true);
    expect(contactOrCode("code 12 34")).toBe(true);
    expect(contactOrCode("zip 11211")).toBe(false);
  });
});
