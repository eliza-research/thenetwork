import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";

describe("extractRedLineTags wheelchair access", () => {
  test("step-free access phrasings read like no stairs", () => {
    expect(extractRedLineTags("no stairs please")).toContain("wheelchair");
    expect(extractRedLineTags("i need no steps")).toContain("wheelchair");
    expect(extractRedLineTags("ramp access please")).toContain("wheelchair");
    expect(extractRedLineTags("elevator access please")).toContain("wheelchair");
  });
  test("an unrelated access mention stays clean", () => {
    expect(extractRedLineTags("i love rooftop access")).not.toContain("wheelchair");
  });
});
