import { describe, expect, test } from "vitest";
import { ReplyFields } from "../src/judgeCommon.ts";

describe("eng-judge-citedfacts-camel", () => {
  test("eng-judge-citedfacts-camel", () => {
    const f = new ReplyFields({ citedFacts: [{ ref: "P1", field: "intents[0]", fact: "likes hiking" }] }, "not an object");
    expect(f.citedFacts()).toEqual([{ ref: "P1", field: "intents[0]", fact: "likes hiking" }]);
  });
});
