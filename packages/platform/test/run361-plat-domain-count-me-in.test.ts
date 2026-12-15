import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-count-me-in", () => {
  test("plat-domain-count-me-in", () => {
    expect(parseDomainCommand("count me in for dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
