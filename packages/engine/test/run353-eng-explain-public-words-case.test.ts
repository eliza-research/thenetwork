import { describe, expect, test } from "vitest";
import { privateVocabulary } from "../src/explain.ts";

describe("eng-explain-public-words-case", () => {
  test("eng-explain-public-words-case", () => {
    const w = { events: [], pack: { explain: { publicWords: ["Coffee"] } }, get: () => ({ share: [], m: { name: "Ana" }, privateValues: ["coffee"], match: [] }) } as never;
    expect(privateVocabulary(w, ["m1" as never]).has("coffee")).toBe(false);
  });
});
