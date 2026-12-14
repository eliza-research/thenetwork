import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

const host = defaultApps().friends;

describe("set_availability duplicate entries", () => {
  test("the same day or window in another case is kept once", () => {
    const r = checkArgs("set_availability", {
      days: ["Tue", " tue ", "TUE", "wed"],
      windows: ["9-11", " 9-11 ", "17-19"],
    }, ["friends"], host);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.availability?.days).toEqual(["Tue", "wed"]);
      expect(r.availability?.windows).toEqual(["9-11", "17-19"]);
    }
  });

  test("distinct days and windows keep their order", () => {
    const r = checkArgs("set_availability", { days: ["fri", "mon"], windows: ["17-19", "9-11"] }, ["friends"], host);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.availability?.days).toEqual(["fri", "mon"]);
      expect(r.availability?.windows).toEqual(["17-19", "9-11"]);
    }
  });
});
