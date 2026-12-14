import { describe, expect, test } from "vitest";
import { TAG_BY_ID, TAG_INT_BY_ID } from "../src/tags/ontology.ts";

describe("tag by-id maps", () => {
  test("cannot be mutated through the export", () => {
    expect(() => (TAG_BY_ID as Map<string, unknown>).set("run310b-probe", undefined)).toThrow(TypeError);
    expect(() => (TAG_BY_ID as Map<string, unknown>).delete("run310b-probe")).toThrow(TypeError);
    expect(() => (TAG_INT_BY_ID as Map<string, number>).set("run310b-probe", 0)).toThrow(TypeError);
    expect(() => (TAG_INT_BY_ID as Map<string, number>).clear()).toThrow(TypeError);
  });
});
