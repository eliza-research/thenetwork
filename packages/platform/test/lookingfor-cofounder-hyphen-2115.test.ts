import { expect, test } from "vitest";
import { lookingForDomains } from "../src/apps.ts";

test("lookingForDomains reads a hyphenated co-founder as career, like the joined spelling", () => {
  expect(lookingForDomains("looking for a co-founder")).toEqual(["career"]);
  expect(lookingForDomains("looking for co-founders")).toEqual(["career"]);
  expect(lookingForDomains("looking for a co founder")).toEqual(["career"]);
  expect(lookingForDomains("looking for a cofounder")).toEqual(["career"]);
  expect(lookingForDomains("not looking for a co-founder")).toEqual([]);
});
