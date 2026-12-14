import { describe, expect, test } from "vitest";
import { makeDatingPack } from "../src/packs/dating/index.ts";

const romanceOf = (tag: string) =>
  makeDatingPack().ontology.constraints([{ tags: [tag] }] as never).romance;

describe("dating pack romance age tag", () => {
  test("a valid range is kept", () => {
    expect(romanceOf("romance:age:25-40")).toMatchObject({ ageMin: 25, ageMax: 40 });
    expect(romanceOf("romance:age:18-18")).toMatchObject({ ageMin: 18, ageMax: 18 });
  });

  test("an impossible range matches nobody instead of being stored as written", () => {
    for (const tag of ["romance:age:40-25", "romance:age:abc-def", "romance:age:17-30", "romance:age:25", "romance:age:25-"]) {
      expect(romanceOf(tag)).toMatchObject({ ageMin: Infinity, ageMax: -Infinity });
    }
  });
});
