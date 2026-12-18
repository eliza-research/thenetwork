import { describe, expect, test } from "vitest";
import { lookingFor } from "../src/apps.ts";

describe("plat-lookingfor-cliques", () => {
  test("plat-lookingfor-cliques", () => {
    expect(lookingFor("looking for cliques")).toContain("friendship");
    expect(lookingFor("looking for a clique")).toContain("friendship");
    expect(lookingFor("nothing in particular")).toEqual([]);
    expect(lookingFor("weekend football teammates")).not.toContain("friendship");
    expect(lookingFor("my Valorant squad teammates")).not.toContain("friendship");
  });
});
