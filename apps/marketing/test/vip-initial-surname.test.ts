import { describe, expect, test } from "vitest";
import { extractVipSalutation } from "../src/constants.ts";

describe("extractVipSalutation single initial", () => {
  test("initial plus surname greets by that name", () => {
    expect(extractVipSalutation("J. Smith")).toEqual({ salutation: "Hi J. Smith,", firstName: "J." });
    expect(extractVipSalutation("J Smith")).toEqual({ salutation: "Hi J. Smith,", firstName: "J." });
    expect(extractVipSalutation("Maya Chen")).toEqual({ salutation: "Hi Maya,", firstName: "Maya" });
    expect(extractVipSalutation("J.")).toEqual({ salutation: "Hi there,", firstName: "there" });
  });
});
