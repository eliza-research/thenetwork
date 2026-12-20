import { describe, expect, it } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";

describe("red line can't do stairs", () => {
  it("reads can't do stairs like no stairs", () => {
    expect(extractRedLineTags("I can't do stairs")).toEqual(["wheelchair"]);
    expect(extractRedLineTags("I cannot do stairs")).toEqual(["wheelchair"]);
    expect(extractRedLineTags("no stairs please")).toEqual(["wheelchair"]);
    expect(extractRedLineTags("step-free access please")).toEqual(["wheelchair"]);
  });

  it("does not read an able or third-person stairs form as a red line", () => {
    expect(extractRedLineTags("I can do stairs fine")).toEqual([]);
    expect(extractRedLineTags("my sister can't do stairs")).toEqual([]);
    expect(extractRedLineTags("I like taking the stairs")).toEqual([]);
  });
});
