import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-put-me-down", () => {
  test("plat-domain-put-me-down", () => {
    expect(parseDomainCommand("put me down for dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
