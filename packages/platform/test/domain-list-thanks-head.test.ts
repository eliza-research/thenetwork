import { describe, expect, test } from "vitest";
import { parseDomainCommand } from "../src/apps.ts";

describe("thanks-headed domain list request", () => {
  test("reads a thanks head before the domain list request", () => {
    expect(parseDomainCommand("thanks, show my domains")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("thank you, list my domains")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("thanks so much, my domains")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("my domains")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("thx, show my domains")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("ty, list my domains")).toEqual({ action: "list", domains: [] });
    expect(parseDomainCommand("thx, what domains do I have")).toEqual({ action: "list", domains: [] });
  });

  test("keeps quoted, refused, conditional and other-person forms unread", () => {
    expect(parseDomainCommand('"thanks, show my domains"')).toBeNull();
    expect(parseDomainCommand("she said thanks, show my domains")).toBeNull();
    expect(parseDomainCommand("no thanks, show my domains")).toBeNull();
    expect(parseDomainCommand("if I say thanks, show my domains")).toBeNull();
    expect(parseDomainCommand("thanks, show her domains")).toBeNull();
    expect(parseDomainCommand("thanks, show my domains to her")).toBeNull();
  });
});
