import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-widowers-dating", () => {
  test("plat-domain-widowers-dating", () => {
    expect(parseDomainCommand("enable widowers")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable widower")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable dating")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable widows")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable widow")).toEqual({ action: "enable", domains: ["dating"] });
    expect(parseDomainCommand("enable widowed")).toEqual({ action: "enable", domains: ["dating"] });
  });
});
