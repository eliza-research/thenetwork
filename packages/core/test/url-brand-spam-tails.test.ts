import { describe, expect, test } from "vitest";
import { containsUrlOrBrandSpam } from "../src/externalMatchmaker.ts";
describe("containsUrlOrBrandSpam tails", () => {
  test("linktree / sign up now / get the app / use my code are blocked", () => {
    for (const s of ["find me on linktree", "sign up now", "get the app", "use my code", "download the app"]) {
      expect(containsUrlOrBrandSpam(s), s).toBe(true);
    }
  });
  test("controls: ordinary meetup copy passes", () => {
    expect(containsUrlOrBrandSpam("we met at the cafe near the park")).toBe(false);
    expect(containsUrlOrBrandSpam("download the menu when you arrive")).toBe(false);
  });
});
