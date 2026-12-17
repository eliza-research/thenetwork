import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";
import { contract, contractTest } from "../properties.ts";

describe("contractTest", () => {
  const identity = contract({ input: Schema.Number, run: (n: number) => n, deterministic: true });

  it("refuses a property name inherited from Object.prototype instead of running it as the check", () => {
    expect(() => contractTest("identity", identity, "toString")).toThrow("identity declares no toString property");
    expect(() => contractTest("identity", identity, "constructor")).toThrow("identity declares no constructor property");
  });

  it("refuses a property the contract does not declare", () => {
    expect(() => contractTest("identity", identity, "idempotent")).toThrow("identity declares no idempotent property");
  });
});
