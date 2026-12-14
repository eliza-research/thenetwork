import { describe, expect, test } from "vitest";
import { solanaTarget } from "../../targets/solana.ts";
import { solidityTarget } from "../../targets/solidity.ts";
import { swiftTarget } from "../../targets/swift.ts";

describe("Solana/Solidity/Swift target backends", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(solanaTarget)).toBe(true);
    expect(Object.isFrozen(solidityTarget)).toBe(true);
    expect(Object.isFrozen(swiftTarget)).toBe(true);
  });
});
