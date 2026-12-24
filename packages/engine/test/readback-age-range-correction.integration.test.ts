import { describe, expect, it } from "vitest";
import { extractLoveProfile } from "../src/packs/love/extract.ts";
import { applyCorrection, readBack } from "../src/packs/love/onboard.ts";

describe("dating onboarding read-back decade age-range correction", () => {
  const profile = () => extractLoveProfile([
    "I'm a woman, 30, zip 11211, looking for men 25-35, within 10 miles, something casual.",
  ]);

  it("confirms an unchanged profile on a plain yes", () => {
    const p = profile();
    expect(readBack(p)).toContain("25-35");
    const answered = applyCorrection(p, "yes");
    expect(answered.ageRange?.value).toEqual([25, 35]);
    expect(answered.confirmed).toBe(true);
    expect(answered.matchable).toBe(true);
  });

  it("reads an affirmed word-decade range correction instead of confirming the old range", () => {
    const answered = applyCorrection(profile(), "yes, late twenties to mid thirties");
    expect(answered.ageRange?.value).toEqual([26, 36]);
    expect(answered.confirmed).toBe(false);
    expect(answered.matchable).toBe(false);
  });

  it("reads an affirmed single-decade and decade-pair correction with optional polite suffixes", () => {
    const pair = applyCorrection(profile(), "yes, early to mid thirties");
    expect(pair.ageRange?.value).toEqual([30, 36]);
    expect(pair.confirmed).toBe(false);
    expect(pair.matchable).toBe(false);

    const single = applyCorrection(profile(), "yeah, thirties instead");
    expect(single.ageRange?.value).toEqual([30, 39]);
    expect(single.confirmed).toBe(false);
    expect(single.matchable).toBe(false);

    const numericDecade = applyCorrection(profile(), "yes, 28 to early 30s");
    expect(numericDecade.ageRange?.value).toEqual([28, 33]);
    expect(numericDecade.confirmed).toBe(false);
    expect(numericDecade.matchable).toBe(false);
  });

  it("ignores self-decade statements, non-age decade mentions, and answers to other questions", () => {
    const p = profile();
    expect(applyCorrection(p, "yes, in my thirties").ageRange?.value).toEqual([25, 35]);
    expect(applyCorrection(p, "yes, thirties music").ageRange?.value).toEqual([25, 35]);
    expect(extractLoveProfile([{ text: "yes, late twenties to mid thirties", asked: "seeks" }], p).ageRange?.value).toEqual([25, 35]);
    expect(extractLoveProfile([{ text: "yes, thirties", asked: "distance" }], p).ageRange?.value).toEqual([25, 35]);
  });
});

describe("love onboarding spelled Spanish compound own ages", () => {
  it("reads a compound spelled tengo age like its digit twin", () => {
    expect(extractLoveProfile(["tengo sesenta y ocho años"]).age?.value).toBe(68);
    expect(extractLoveProfile(["tengo veinticinco años"]).age?.value).toBe(25);
    expect(extractLoveProfile(["tengo treinta y un años"]).age?.value).toBe(31);
    expect(extractLoveProfile(["tengo noventa y nueve años"]).age?.value).toBe(99);
    expect(extractLoveProfile(["tengo veintiún años"]).age?.value).toBe(21);
    expect(extractLoveProfile(["tengo 68 años"]).age?.value).toBe(68);
    expect(extractLoveProfile(["tengo 25 años"]).age?.value).toBe(25);
  });

  it("reads a compound cumplo age at the preceding birthday age, not the bare tens word", () => {
    expect(extractLoveProfile(["cumplo sesenta y ocho años"]).age?.value).toBe(67);
    expect(extractLoveProfile(["cumplo 68 años"]).age?.value).toBe(67);
    expect(extractLoveProfile(["cumplo veinticinco en mayo"]).age?.value).toBe(24);
    expect(extractLoveProfile(["cumplo nueve años"]).age?.value).toBeUndefined();
  });

  it("keeps non-age compound phrases unread", () => {
    expect(extractLoveProfile(["tengo sesenta y ocho gatos"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["tengo veinticinco meses"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["mi hijo tiene sesenta y ocho años"]).age?.value).toBeUndefined();
  });
});

describe("love onboarding spelled Spanish single-digit own ages", () => {
  it("reads a spelled one-nine tengo age like its digit twin", () => {
    expect(extractLoveProfile(["tengo nueve años"]).age?.value).toBe(9);
    expect(extractLoveProfile(["tengo nueve años"]).declined).toBe(true);
    expect(extractLoveProfile(["tengo cinco años"]).age?.value).toBe(5);
    expect(extractLoveProfile(["tengo siete años"]).age?.value).toBe(7);
    expect(extractLoveProfile(["tengo un año"]).age?.value).toBe(1);
    expect(extractLoveProfile(["hola, tengo ocho años"]).age?.value).toBe(8);
  });

  it("keeps digit twins identical and non-age Spanish phrases unread", () => {
    expect(extractLoveProfile(["tengo 9 años"]).age?.value).toBe(9);
    expect(extractLoveProfile(["tengo 9 años"]).declined).toBe(true);
    expect(extractLoveProfile(["tengo diez años"]).age?.value).toBe(10);
    expect(extractLoveProfile(["tengo once años"]).age?.value).toBe(11);
    expect(extractLoveProfile(["tengo 68 años"]).age?.value).toBe(68);
    expect(extractLoveProfile(["tengo nueve gatos"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["tengo nueve meses"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["mi hijo tiene nueve años"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["cumplo nueve años"]).age?.value).toBeUndefined();
  });

  it("keeps spelled one-nine duration idioms unread while clause-final ages still read", () => {
    expect(extractLoveProfile(["tengo un año viviendo en Austin"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["tengo dos años de experiencia"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["tengo nueve años de experiencia"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["tengo un año soltero"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["tengo nueve años y vivo en Austin"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["tengo nueve años de edad"]).age?.value).toBe(9);
    expect(extractLoveProfile(["tengo nueve años de edad"]).declined).toBe(true);
    expect(extractLoveProfile(["tengo nueve años, me llamo Ana"]).age?.value).toBe(9);
  });
});

describe("love onboarding Spanish birthday and age-label own ages", () => {
  it("reads a past Spanish birthday at the age just turned, like its digit twin", () => {
    expect(extractLoveProfile(["cumplí 18 años"]).age?.value).toBe(18);
    expect(extractLoveProfile(["cumplí veinticinco años"]).age?.value).toBe(25);
    expect(extractLoveProfile(["cumplí sesenta y ocho años"]).age?.value).toBe(68);
    expect(extractLoveProfile(["acabo de cumplir 30 años"]).age?.value).toBe(30);
    expect(extractLoveProfile(["cumplí 17 en mayo"]).age?.value).toBe(17);
    expect(extractLoveProfile(["cumplí 25 años ayer"]).age?.value).toBe(25);
    expect(extractLoveProfile(["cumplí nueve años"]).age?.value).toBe(9);
    expect(extractLoveProfile(["cumplí nueve años"]).declined).toBe(true);
  });

  it("reads an upcoming Spanish birthday at the preceding age", () => {
    expect(extractLoveProfile(["voy a cumplir 18 años"]).age?.value).toBe(17);
    expect(extractLoveProfile(["voy a cumplir veinticinco en mayo"]).age?.value).toBe(24);
    expect(extractLoveProfile(["estoy por cumplir 40"]).age?.value).toBe(39);
    expect(extractLoveProfile(["a punto de cumplir sesenta y ocho años"]).age?.value).toBe(67);
    expect(extractLoveProfile(["voy a cumplir 25 años pronto"]).age?.value).toBe(24);
  });

  it("reads explicit Spanish age labels like their English twins", () => {
    expect(extractLoveProfile(["mi edad es 25"]).age?.value).toBe(25);
    expect(extractLoveProfile(["mi edad es veinticinco años"]).age?.value).toBe(25);
    expect(extractLoveProfile(["mi edad es nueve"]).age?.value).toBe(9);
    expect(extractLoveProfile(["edad: 31"]).age?.value).toBe(31);
  });

  it("keeps Spanish anniversary and duration phrases unread", () => {
    expect(extractLoveProfile(["cumplí 5 años de casado"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["cumplí 10 años trabajando aquí"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["cumplí 2 años en la empresa"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["cumplí nueve años de casado"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["voy a cumplir 5 años de casado"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["voy a cumplir 3 años de servicio"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["voy a cumplir 5 años trabajando"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["la edad de mi hermano es 25"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["edad mínima 18 para entrar"]).age?.value).toBeUndefined();
  });
});
