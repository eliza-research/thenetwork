import { describe, expect, test } from "vitest";
import { privateVocabulary } from "../src/explain.ts";

describe("eng-explain-publicwords-case", () => {
  test("eng-explain-publicwords-case", () => {
    const w = { events: [], pack: { explain: { publicWords: ["Chess"] } }, get: () => ({ share: [], privateValues: ["chess club"], match: [], m: { name: "A" } }) } as never;
    expect(privateVocabulary(w, ["m1"] as never).has("chess")).toBe(false);
    expect(privateVocabulary(w, ["m1"] as never).has("club")).toBe(true);
  });
});
