import { describe, expect, it } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";

describe("red line can't be around smoke", () => {
  it("reads can't be around smoke as smoke-free, like no smoking", () => {
    expect(extractRedLineTags("I can't be around smoke")).toEqual(["smoke_free"]);
    expect(extractRedLineTags("I cannot be around cigarette smoke")).toEqual(["smoke_free"]);
    expect(extractRedLineTags("secondhand smoke is a problem for me")).toEqual(["smoke_free"]);
    expect(extractRedLineTags("no smoking please")).toEqual(["smoke_free"]);
  });

  it("does not read a plain or third-person smoke form as smoke-free", () => {
    expect(extractRedLineTags("I can be around smoke fine")).toEqual([]);
    expect(extractRedLineTags("my sister can't be around smoke")).toEqual([]);
    expect(extractRedLineTags("I like the smell of wood smoke")).toEqual([]);
  });
});
