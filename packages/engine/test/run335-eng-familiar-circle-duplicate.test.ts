import { describe, expect, test } from "vitest";
import { familiarCircle } from "../src/packs/friendship/generators.ts";

describe("eng-familiar-circle-duplicate", () => {
  test("eng-familiar-circle-duplicate", () => {
    const profile = (id: string) => ({ id, memberId: id, standing: 1, ordinal: 1, uncertainty: 0 });
    const w = { match: { profileIn: (id: string) => profile(id), value: () => 1 } } as never;
    expect(familiarCircle(w, ["a", "a", "b"])).toBeUndefined(); expect(familiarCircle(w, ["a", "b"])?.members).toEqual(["a", "b"]);
  });
});
