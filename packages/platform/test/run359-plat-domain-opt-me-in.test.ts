import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-opt-me-in", () => {
  test("plat-domain-opt-me-in", () => {
    expect(parseDomainCommand("opt me in to dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
