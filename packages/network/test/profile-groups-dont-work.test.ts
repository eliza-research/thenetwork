import { expect, test } from "vitest";
import { extractProfile } from "../src/classify.ts";

test("reads a groups refusal as groups false", () => {
  for (const text of ["groups don't work for me", "no groups for me", "I'm not a group person", "groups aren't for me"]) {
    expect(extractProfile(text).groups).toBe(false);
  }
});

test("keeps group offers and third-person forms unchanged", () => {
  expect(extractProfile("groups work for me").groups).toBe(true);
  expect(extractProfile("prefer groups").groups).toBe(true);
  expect(extractProfile("my sister is not a group person").groups).toBeUndefined();
  expect(extractProfile("groups work for my sister").groups).toBeUndefined();
});
