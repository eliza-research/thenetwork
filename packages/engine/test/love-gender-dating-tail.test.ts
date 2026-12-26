import { describe, expect, test } from "vitest";
import { extractLoveProfile } from "../src/packs/love/extract.ts";

describe("love gender extraction with dating tail (#25094)", () => {
  test("extracts stated gender and seeking from 'I'm a woman dating men' forms", () => {
    const cases: Array<{ text: string; gender: string; seeks: string[] }> = [
      { text: "I'm a woman dating men in brooklyn", gender: "woman", seeks: ["man"] },
      { text: "I am a guy dating women in Manhattan", gender: "man", seeks: ["woman"] },
      { text: "im a nonbinary person dating women", gender: "nonbinary", seeks: ["woman"] },
      { text: "Woman dating men in Brooklyn", gender: "woman", seeks: ["man"] },
      { text: "I'm a woman love hiking and looking for men", gender: "woman", seeks: ["man"] },
    ];
    for (const c of cases) {
      const res = extractLoveProfile([c.text]);
      expect(res.gender?.value, c.text).toBe(c.gender);
      expect(res.seeks?.value, c.text).toEqual(c.seeks);
    }
  });

  test("does not treat third-party dating statements as the sender's own gender", () => {
    const res = extractLoveProfile(["My sister is a woman dating men in brooklyn."]);
    expect(res.gender).toBeUndefined();
  });
});
