import { describe, expect, test } from "vitest";
import { parseYesNo, consentOf } from "../src/classify.ts";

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
    "i can't miss out",
    "no puedo esperar más",
    "no voy a faltar a la cita",
  ];
  for (const text of yeses) {
    test(`"${text}" reads as a consent yes in both readers`, () => {
      expect(consentOf(text).answer).toBe("yes");
      expect(parseYesNo(text)).toBe("yes");
    });
  }

  test("harmless can't phrases are unclear, never a refusal", () => {
    expect(consentOf("can't believe it!").answer).toBe("unclear");
    expect(consentOf("no puedo creerlo").answer).toBe("unclear");
    expect(consentOf("yes, can't believe it!").answer).toBe("yes");
    expect(consentOf("can't complain").answer).toBe("unclear");
    expect(consentOf("can't resist").answer).toBe("unclear");
    expect(consentOf("can't go wrong").answer).toBe("unclear");
  });

  test("the plain refusals underneath stay refusals", () => {
    expect(consentOf("no puedo").answer).toBe("no");
    expect(consentOf("no voy el jueves").answer).toBe("no");
    expect(consentOf("no quiero perder tiempo").answer).toBe("no");
    expect(consentOf("i can't miss work").answer).toBe("no");
    expect(consentOf("no way i can miss work").answer).toBe("no");
    expect(consentOf("i can't miss out on work").answer).toBe("no");
    expect(consentOf("i won't miss out on overtime").answer).toBe("no");
    expect(consentOf("no voy a faltar al trabajo").answer).toBe("no");
    expect(consentOf("no puedo esperar más de diez minutos").answer).toBe("no");
    expect(consentOf("no puedo esperar más, me voy").answer).toBe("no");
    expect(consentOf("no puedo esperar a que llegues").answer).toBe("no");
    expect(consentOf("imposible que falte al trabajo").answer).toBe("no");
  });
});
