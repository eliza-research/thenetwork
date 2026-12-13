import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";
describe(""can't be around cigarette smoke" reads as a smoke-free red line", () => {
  test("can't be around smoke reads as smoke-free", () => {
    expect(extractRedLineTags("i can't be around cigarette smoke")).toContain("smoke_free");
    expect(extractRedLineTags("i can't be around smoke")).toContain("smoke_free");
    expect(extractRedLineTags("no smoking please")).toContain("smoke_free");
  });
});
