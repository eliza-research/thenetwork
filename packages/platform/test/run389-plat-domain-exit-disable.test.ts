import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-exit-disable", () => {
  test("plat-domain-exit-disable", () => {
    expect(parseDomainCommand("exit dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
