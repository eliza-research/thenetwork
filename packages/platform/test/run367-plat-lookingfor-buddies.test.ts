import { describe, expect, test } from "vitest";
import { lookingFor, parseDomainCommand } from "../src/apps.ts";

describe("plat-lookingfor-buddies", () => {
  test("plat-lookingfor-buddies", () => {
    expect(lookingFor("looking for buddies")).toContain("friends");
    expect(lookingFor("nothing in particular")).toEqual([]);
  });
});
