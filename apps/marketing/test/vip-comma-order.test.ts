import { describe, expect, test } from "vitest";
import { extractVipSalutation } from "../src/constants.ts";

describe("extractVipSalutation comma order", () => {
  test("surname, first name greets by the first name", () => {
    expect(extractVipSalutation("Chen, Maya")).toEqual({ salutation: "Hi Maya,", firstName: "Maya" });
    expect(extractVipSalutation("Maya Chen")).toEqual({ salutation: "Hi Maya,", firstName: "Maya" });
    expect(extractVipSalutation("")).toEqual({ salutation: "Hi there,", firstName: "there" });
  });
});
