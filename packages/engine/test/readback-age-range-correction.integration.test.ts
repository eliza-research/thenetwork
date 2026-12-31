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

describe("love onboarding Portuguese own ages", () => {
  it("reads a Portuguese tenho age like its digit twin", () => {
    expect(extractLoveProfile(["tenho 25 anos"]).age?.value).toBe(25);
    expect(extractLoveProfile(["tenho vinte e cinco anos"]).age?.value).toBe(25);
    expect(extractLoveProfile(["tenho sessenta e oito anos"]).age?.value).toBe(68);
    expect(extractLoveProfile(["tenho noventa e nove anos"]).age?.value).toBe(99);
    expect(extractLoveProfile(["tenho dezessete anos"]).age?.value).toBe(17);
    expect(extractLoveProfile(["tenho dezassete anos"]).age?.value).toBe(17);
    expect(extractLoveProfile(["tenho 25 anos de idade"]).age?.value).toBe(25);
  });

  it("reads a spelled one-nine tenho age like its digit twin", () => {
    expect(extractLoveProfile(["tenho nove anos"]).age?.value).toBe(9);
    expect(extractLoveProfile(["tenho nove anos"]).declined).toBe(true);
    expect(extractLoveProfile(["tenho nove anos de idade"]).age?.value).toBe(9);
    expect(extractLoveProfile(["tenho um ano"]).age?.value).toBe(1);
    expect(extractLoveProfile(["olá, tenho oito anos"]).age?.value).toBe(8);
  });

  it("keeps Portuguese duration idioms and third-party ages unread", () => {
    expect(extractLoveProfile(["tenho 5 anos de experiência"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["tenho 25 anos de casado"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["tenho vinte e cinco anos de experiência"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["tenho dois anos de experiência"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["tenho cinco anos de casado"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["tenho nove gatos"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["tenho vinte e cinco meses"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["meu irmão tem 25 anos"]).age?.value).toBeUndefined();
  });

  it("reads past and upcoming Portuguese birthdays like their English twins", () => {
    expect(extractLoveProfile(["fiz 18 anos"]).age?.value).toBe(18);
    expect(extractLoveProfile(["fiz vinte e cinco anos"]).age?.value).toBe(25);
    expect(extractLoveProfile(["completei 30 anos"]).age?.value).toBe(30);
    expect(extractLoveProfile(["fiz 25 anos ontem"]).age?.value).toBe(25);
    expect(extractLoveProfile(["fiz 5 anos de casado"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["faço 18 em maio"]).age?.value).toBe(17);
    expect(extractLoveProfile(["faço 18 anos amanhã"]).age?.value).toBe(17);
    expect(extractLoveProfile(["vou fazer vinte e cinco em maio"]).age?.value).toBe(24);
    expect(extractLoveProfile(["estou para fazer 40"]).age?.value).toBe(39);
    expect(extractLoveProfile(["vou fazer 3 anos de serviço"]).age?.value).toBeUndefined();
  });

  it("reads explicit Portuguese age labels", () => {
    expect(extractLoveProfile(["minha idade é 25"]).age?.value).toBe(25);
    expect(extractLoveProfile(["minha idade é vinte e cinco anos"]).age?.value).toBe(25);
    expect(extractLoveProfile(["idade: 31"]).age?.value).toBe(31);
    expect(extractLoveProfile(["idade mínima 18 para entrar"]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["a idade do meu irmão é 25"]).age?.value).toBeUndefined();
  });
});
