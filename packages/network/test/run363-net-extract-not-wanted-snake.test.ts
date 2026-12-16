import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-not-wanted-snake", () => {
  test("net-extract-not-wanted-snake", () => {
    expect(validateUnderstood({ not_wanted: ["dating"] }).notWanted).toEqual(["dating"]);
  });
});
