import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Galician counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "foi xenial", "a conversa foi xenial",
      "a cita foi xenial", "foi estupendo",
      "foi estupenda", "foi marabilloso",
      "conectamos moi ben", "levámonos moi ben",
      "houbo moita química", "temos moita química",
      "gocei moito", "gustoume moito",
      "foi fácil falar con el", "foi fácil falar con ela",
      "a conversa foi fácil", "gustoume a conversa",
      "pasámolo xenial", "pasámolo moi ben",
      "paseino xenial", "divertinme moito",
      "foi moi ben", "saíu moi ben",
      "todo foi moi ben", "é moi agradable",
      "é moi simpático", "é moi simpática",
      "é moi divertido", "é moi divertida",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "non temos nada en común", "non temos moito en común",
      "non houbo química", "non houbo conexión",
      "non temos química", "non é o meu tipo",
      "non é o meu estilo", "non me gustou",
      "non gocei", "non me gustou a conversa",
      "foi maleducado", "foi maleducada",
      "foi desagradable", "non foi xenial",
      "non foi ben", "non foi moi ben",
      "sentinme incómodo", "sentinme incómoda",
      "foi moi malo", "foi espantoso",
      "a conversa foi aburrida", "foi aburrido",
      "foi incómodo", "o ambiente foi raro",
      "foi raro", "foi pasable",
      "foi así así",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "gustaríame quedar outra vez", "quero quedar outra vez",
      "gustaríame quedar contigo outra vez", "quero quedar contigo outra vez",
      "gustaríame quedar con ana outra vez", "gustaríame quedar con ana maria outra vez",
      "gustaríame quedar outra vez con ana", "gustaríame verte outra vez",
      "gustaríame ver a ana outra vez", "espero que quedemos outra vez",
      "quedemos outra vez", "gustaríame falar outra vez",
      "gustaríame falar contigo outra vez", "gustaríame quedar con alpha-beta outra vez",
      "foi xenial, gustaríame quedar outra vez",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "non quero quedar outra vez", "non me gustaría quedar outra vez",
      "prefiro non quedar outra vez", "non teño interese en quedar outra vez",
      "non quero quedar contigo outra vez", "non me gustaría quedar contigo outra vez",
      "non quero quedar outra vez contigo", "non quero verte outra vez",
      "unha vez é suficiente", "unha vez abonda",
      "non fai falta quedar outra vez", "non  quero quedar outra vez",
      "foi moi ben pero non quero quedar outra vez",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("non quero quedar con ana outra vez", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("non quero quedar con ana outra vez", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("non quero quedar con marko outra vez", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("non quero quedar outra vez con ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("non me gustaría quedar con ana outra vez", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("prefiro non quedar con ana outra vez", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("non teño interese en quedar con ana outra vez", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("non quero ver a ana outra vez", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("non quero ver a ana outra vez", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("non quero quedar con ana maria outra vez", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("non quero quedar con ana maria outra vez", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("non quero quedar con xosé outra vez", ["Xos\u00e9"])).toBe(true);
    expect(againDeclineForCounterpart("non quero quedar con xosé outra vez", ["Xos"])).toBe(false);
    expect(againDeclineForCounterpart("non quero quedar con xose\u0301 outra vez", ["Xos\u00e9"])).toBe(true);
    expect(againDeclineForCounterpart("non quero quedar con robin outra vez", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("non quero quedar con robin outra vez", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("non quero quedar con jon outra vez", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("gustaríame quedar con ana outra vez", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("gustaríame ver a película outra vez", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("non quero quedar co meu irmán outra vez", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("non quero quedar contigo outra vez", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("non quero quedar con marko outra vez", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("non estou seguro, gustaríame quedar con ana outra vez", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("non quero quedar con alpha-beta outra vez", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("non quero quedar con alpha-beta outra vez", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("non quero quedar con alpha-beta outra vez", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("non quero quedar outra vez con alpha-beta", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("non quero quedar outra vez con alpha-beta", ["Beta"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["grazas", "neutral", false],
      ["moitas grazas", "neutral", false],
      ["grazas outra vez", "neutral", false],
      ["grazas de novo", "neutral", false],
      ["non estou seguro, gustaríame quedar outra vez", "neutral", false],
      ["non estou segura, gustaríame quedar outra vez", "neutral", false],
      ["quizais quedemos outra vez", "neutral", false],
      ["quizais, gustaríame quedar outra vez", "neutral", false],
      ["non estou seguro de quedar outra vez", "neutral", false],
      ["non estou seguro, gustaríame quedar con ana outra vez", "neutral", false],
      ["gustaríame quedar outra vez, pero non estou seguro", "neutral", false],
      ["non estou seguro, pero gustaríame quedar outra vez", "neutral", true],
      ["non estou seguro, pero gustaríame quedar con ana outra vez", "neutral", true],
      ["a película foi xenial", "neutral", false],
      ["a película foi aburrida", "neutral", false],
      ["o café estaba bo", "neutral", false],
      ["o café estaba malo", "neutral", false],
      ["a comida estaba boa", "neutral", false],
      ["a música foi xenial", "neutral", false],
      ["o tempo foi horrible", "neutral", false],
      ["o lugar foi marabilloso", "neutral", false],
      ["o persoal foi agradable", "neutral", false],
      ["o persoal foi maleducado", "neutral", false],
      ["a cadeira era dura", "neutral", false],
      ["gustoume o café", "neutral", false],
      ["non me gustou o café", "neutral", false],
      ["gustoume a película", "neutral", false],
      ["gustoume a música", "neutral", false],
      ["gustaríame ver a película outra vez", "neutral", false],
      ["gustaríame quedar co meu irmán outra vez", "neutral", false],
      ["gustaríame quedar coa miña irmá outra vez", "neutral", false],
      ["non quero quedar co meu irmán outra vez", "neutral", false],
      ["non quero quedar outra vez coa miña irmá", "neutral", false],
      ["non foi aburrido", "neutral", false],
      ["non foi incómodo", "neutral", false],
      ["non foi maleducado", "neutral", false],
      ["non foi raro", "neutral", false],
      ["non foi horrible", "neutral", false],
      ["estaba canso", "neutral", false],
      ["teño fame", "neutral", false],
      ["teño traballo mañá", "neutral", false],
      ["quedamos mañá", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
