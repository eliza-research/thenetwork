import { describe, expect, test } from "vitest";
import { extractVipSalutation } from "../src/constants.ts";

describe("extractVipSalutation accented names", () => {
  test("accented first names greet by name", () => {
    expect(extractVipSalutation("José García")).toEqual({ salutation: "Hi José,", firstName: "José" });
    expect(extractVipSalutation("Zoë Saldana")).toEqual({ salutation: "Hi Zoë,", firstName: "Zoë" });
    expect(extractVipSalutation("Maya Chen")).toEqual({ salutation: "Hi Maya,", firstName: "Maya" });
    expect(extractVipSalutation("")).toEqual({ salutation: "Hi there,", firstName: "there" });
  });
});
