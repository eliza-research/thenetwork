import { describe, expect, test } from "vitest";
import { FAMILY } from "../src/apps/peon/skills.ts";

describe("peon family-by-id map", () => {
  test("cannot be mutated through the export", () => {
    expect(() => (FAMILY as Map<string, never>).set("run309b-probe" as string, undefined as never)).toThrow(TypeError);
    expect(() => (FAMILY as Map<string, never>).delete("run309b-probe" as string)).toThrow(TypeError);
    expect(() => (FAMILY as Map<string, never>).clear()).toThrow(TypeError);
  });
});
