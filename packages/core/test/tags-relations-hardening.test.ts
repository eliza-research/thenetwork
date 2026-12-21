import { describe, expect, test } from "vitest";
import {
  TAG_RELATIONS,
  ancestorsOf,
  complementsOf,
  descendantsOf,
  hardConflictsOf,
  hierarchyCreditPm,
  softConflictsOf,
  tagSubsumes,
} from "../src/tags/relations.ts";

describe("tags/relations immutability and blank-tag guards", () => {
  test("freezes TAG_RELATIONS, lookup arrays, and nested edge/ancestor objects against caller mutation", () => {
    expect(Object.isFrozen(TAG_RELATIONS)).toBe(true);
    expect(Object.isFrozen(TAG_RELATIONS[0])).toBe(true);

    const ancs = ancestorsOf("interest:bouldering");
    expect(Object.isFrozen(ancs)).toBe(true);
    expect(Object.isFrozen(ancs[0])).toBe(true);

    const comps = complementsOf("pet:has_dogs");
    expect(Object.isFrozen(comps)).toBe(true);
    expect(Object.isFrozen(comps[0])).toBe(true);

    const hards = hardConflictsOf("pet:has_cats");
    expect(Object.isFrozen(hards)).toBe(true);
    expect(Object.isFrozen(hards[0])).toBe(true);

    const softs = softConflictsOf("lifestyle:early_bird");
    expect(Object.isFrozen(softs)).toBe(true);
    expect(Object.isFrozen(softs[0])).toBe(true);
    expect(Object.isFrozen(softs[0]!.lanes)).toBe(true);

    expect(Object.isFrozen(ancestorsOf("unknown:tag"))).toBe(true);
    expect(Object.isFrozen(hardConflictsOf("unknown:tag"))).toBe(true);
  });

  test("descendantsOf returns an immutable ReadonlySet view that cannot be mutated via Set methods", () => {
    const desc = descendantsOf("interest:outdoors");
    expect(desc.has("interest:bouldering")).toBe(true);
    expect(desc.size).toBeGreaterThan(0);
    expect(Object.isFrozen(desc)).toBe(true);
    expect("clear" in desc).toBe(false);
    expect("add" in desc).toBe(false);
    expect("delete" in desc).toBe(false);

    const empty = descendantsOf("unknown:tag");
    expect(empty.size).toBe(0);
    expect(Object.isFrozen(empty)).toBe(true);
    expect("add" in empty).toBe(false);
    expect([...desc]).toContain("interest:bouldering");
  });

  test("tagSubsumes returns false for blank, whitespace-only, or non-string tag IDs", () => {
    expect(tagSubsumes("", "")).toBe(false);
    expect(tagSubsumes("   ", "   ")).toBe(false);
    expect(tagSubsumes(undefined as unknown as string, undefined as unknown as string)).toBe(false);
    expect(tagSubsumes("interest:outdoors", "")).toBe(false);
    expect(tagSubsumes("", "interest:bouldering")).toBe(false);
    expect(tagSubsumes("interest:outdoors", "interest:bouldering")).toBe(true);
  });

  test("hierarchyCreditPm returns 0 for blank, whitespace-only, or non-string tag IDs", () => {
    expect(hierarchyCreditPm("", "")).toBe(0);
    expect(hierarchyCreditPm("   ", "   ")).toBe(0);
    expect(hierarchyCreditPm(undefined as unknown as string, undefined as unknown as string)).toBe(0);
    expect(hierarchyCreditPm("interest:bouldering", "interest:bouldering")).toBe(1000);
  });
});
