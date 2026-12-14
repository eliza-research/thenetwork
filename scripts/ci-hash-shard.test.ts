import { describe, expect, test } from "vitest";
import { quintShardHash } from "./ci-hash.ts";

describe("quintShardHash model list", () => {
  test("naming one model twice hashes as naming it once", () => {
    expect(quintShardHash(["alpha", "alpha"], "/tmp")).toBe(quintShardHash(["alpha"], "/tmp"));
    expect(quintShardHash(["beta", "alpha", "beta"], "/tmp")).toBe(quintShardHash(["alpha", "beta"], "/tmp"));
  });

  test("different model sets still hash differently", () => {
    expect(quintShardHash(["alpha"], "/tmp")).not.toBe(quintShardHash(["beta"], "/tmp"));
    expect(quintShardHash([], "/tmp")).not.toBe(quintShardHash(["alpha"], "/tmp"));
  });
});
