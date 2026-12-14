import { describe, expect, test } from "vitest";
import { kotlinTarget } from "../../targets/kotlin.ts";
import { pythonTarget } from "../../targets/python.ts";
import { rustTarget } from "../../targets/rust.ts";

describe("Kotlin/Python/Rust target backends", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(kotlinTarget)).toBe(true);
    expect(Object.isFrozen(pythonTarget)).toBe(true);
    expect(Object.isFrozen(rustTarget)).toBe(true);
  });
});
