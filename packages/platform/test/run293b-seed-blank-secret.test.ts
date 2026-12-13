import { describe, expect, test } from "vitest";
import { SeedInvitations } from "../src/seed-invitations.ts";

describe("seed invitations blank secret", () => {
  test("construction refuses an empty or whitespace secret", () => {
    expect(() => new SeedInvitations("", () => 0)).toThrow(/non-blank secret/);
    expect(() => new SeedInvitations("   ", () => 0)).toThrow(/non-blank secret/);
    expect(() => new SeedInvitations("synthetic-unit-secret", () => 0)).not.toThrow();
  });
});
