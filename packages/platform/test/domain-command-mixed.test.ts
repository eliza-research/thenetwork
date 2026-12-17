import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("parseDomainCommand mixed enable and disable", () => {
  test("a message asking to stop one domain and start another is not read as disabling both", () => {
    expect(parseDomainCommand("stop dating and start business")).toBeNull();
    expect(parseDomainCommand("enable friendship and disable dating")).toBeNull();
    expect(parseDomainCommand("turn off business, turn on dating")).toBeNull();
    // Single-action commands still parse as before.
    expect(parseDomainCommand("stop dating")).toEqual({ action: "disable", domains: ["dating"] });
    expect(parseDomainCommand("start business")).toEqual({ action: "enable", domains: ["business"] });
  });
});
