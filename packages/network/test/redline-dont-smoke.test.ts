import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";

describe("red line dont smoke", () => {
  test("dont smoke and quit smoking are smoke-free red lines", () => {
    expect(extractRedLineTags("I don't smoke")).toContain("smoke_free");
    expect(extractRedLineTags("I quit smoking")).toContain("smoke_free");
    expect(extractRedLineTags("I am a non-smoker")).toContain("smoke_free");
  });
});
