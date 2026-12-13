import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";

describe("redline on wagon", () => {
  test("on the wagon is strict_sober", () => {
    expect(extractRedLineTags("I'm on the wagon")).toContain("strict_sober");
    expect(extractRedLineTags("I'm sober")).toContain("strict_sober");
  });
});
