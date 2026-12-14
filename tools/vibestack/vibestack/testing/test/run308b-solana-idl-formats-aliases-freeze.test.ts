import { describe, expect, test } from "vitest";
import { BYTES_ALIASES, PUBKEY_ALIASES, SOLANA_INT_FORMATS } from "../../targets/solana-idl.ts";

describe("Solana IDL formats/aliases", () => {
  test("cannot be mutated through the export", () => {
    expect(() => (PUBKEY_ALIASES as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (PUBKEY_ALIASES as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (PUBKEY_ALIASES as Set<string>).clear()).toThrow(TypeError);
    expect(() => (BYTES_ALIASES as Set<string>).add("run308b-probe")).toThrow(TypeError);
    expect(() => (BYTES_ALIASES as Set<string>).delete("run308b-probe")).toThrow(TypeError);
    expect(() => (BYTES_ALIASES as Set<string>).clear()).toThrow(TypeError);
    expect(Object.isFrozen(SOLANA_INT_FORMATS)).toBe(true);
  });
});
