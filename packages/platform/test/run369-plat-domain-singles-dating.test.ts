import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-singles-dating", () => {
  test("plat-domain-singles-dating", () => {
    expect(parseDomainCommand("enable singles")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
