import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";

describe("redline vape", () => {
  test("don't vape / no vaping is smoke_free", () => {
    expect(extractRedLineTags("I don't vape")).toContain("smoke_free");
    expect(extractRedLineTags("No vaping please")).toContain("smoke_free");
    expect(extractRedLineTags("I need a smoke-free place")).toContain("smoke_free");
  });
});
