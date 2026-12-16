import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-domain-networking-business", () => {
  test("plat-domain-networking-business", () => {
    expect(parseDomainCommand("enable networking")).toEqual({ action: "enable", domains: ["business"] });
    expect(parseDomainCommand("enable work")).toEqual({ action: "enable", domains: ["business"] });
  });
});
