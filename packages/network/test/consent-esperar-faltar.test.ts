import { describe, expect, test } from "vitest";
import { classifyYesNo, consentOf } from "../src/classify.ts";

describe("consent miss and esperar idioms", () => {
  const yeses = [
    "no puedo esperar para verte",
    "no voy a faltar",
    "no me lo pierdo",
    "no me lo perdería",
    "no quiero perdérmelo",
    "imposible que falte",
    "i can't miss it",
    "won't miss it for the world",
    "i don't want to miss it",
    "not gonna miss it",
    "wouldn't miss it",
  ];
  for (const text of yeses) {
    test(`"${text}" reads as a consent yes in both readers`, () => {
      expect(consentOf(text).answer).toBe("yes");
      expect(classifyYesNo(text)).toBe("yes");
    });
  }

  test("harmless can't phrases are unclear, never a refusal", () => {
    expect(consentOf("can't believe it!").answer).toBe("unclear");
    expect(consentOf("no puedo creerlo").answer).toBe("unclear");
    expect(consentOf("yes, can't believe it!").answer).toBe("yes");
  });

  test("the plain refusals underneath stay refusals", () => {
    expect(consentOf("no puedo").answer).toBe("no");
    expect(consentOf("no voy el jueves").answer).toBe("no");
    expect(consentOf("no quiero perder tiempo").answer).toBe("no");
    expect(consentOf("i can't miss work").answer).toBe("no");
    expect(consentOf("no way i can miss work").answer).toBe("no");
  });
});
