import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-take-me-off", () => {
  test("plat-domain-take-me-off", () => {
    expect(parseDomainCommand("take me off dating")).toEqual({ action: "disable", domains: ["dating"] });
  });
});
