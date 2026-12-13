import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";

describe("redline quiet table", () => {
  test("quiet table/corner is low_noise", () => {
    expect(extractRedLineTags("I need a quiet table")).toContain("low_noise");
    expect(extractRedLineTags("A quiet corner please")).toContain("low_noise");
    expect(extractRedLineTags("Somewhere quiet")).toContain("low_noise");
  });
});
