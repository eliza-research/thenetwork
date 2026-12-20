import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Catalan counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "ella m'ha agradat molt", "la trobada va ser fantàstica",
      "la trobada va ser molt agradable", "la conversa va ser interessant",
      "va ser molt agradable", "ell és molt dolç",
      "vam tenir bona química", "vam connectar molt bé",
      "és fàcil parlar amb ella", "vam riure molt",
      "m'ho vaig passar molt bé", "tenim molt en comú",
      "ella és dolça", "ella és molt divertida",
      "ell és interessant", "m'ha agradat conèixer-la",
      "va anar molt bé", "ens ho vam passar molt bé",
      "vaig gaudir de la trobada", "la nit va ser meravellosa",
      "ella és simpàtica", "ells són dolços",
      "les trobades van ser fantàstiques", "les converses van ser interessants",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "no hi havia química", "gens de química",
      "no vam connectar", "no tenim res en comú",
      "no tenim gaire en comú", "no és el meu tipus",
      "no és per a mi", "ella no em va agradar",
      "no en vaig gaudir", "la trobada va ser avorrida",
      "la conversa va ser avorrida", "ell era molt avorrit",
      "em vaig sentir incòmode", "va ser incòmode",
      "ell va ser maleducat", "es va comportar de manera maleducada",
      "ell era fred", "la trobada va ser terrible",
      "va ser terrible", "ell és estrany",
      "ambient estrany", "no va ser res d'especial",
      "va anar molt malament", "no va ser divertit",
      "una experiència incòmoda", "em vaig avorrir",
      "no em va agradar", "ella és estranya",
      "va ser avorrit",
      "no vam tenir bona química", "no vam tenir química",
      "no m'ha agradat", "no m'ha agradat molt",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("negated positives read negative with no again", () => {
    for (const sample of [
      "no vam tenir bona química", "no vam tenir química",
      "no m'ha agradat", "no m'ha agradat molt",
    ]) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
      expect(feedbackOf(sample).again, sample).toBe(false);
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "m'agradaria tornar a quedar", "vull tornar a veure-la",
      "vull tornar a veure'l", "tornem a quedar",
      "espero que tornem a quedar", "espero, que tornem a quedar",
      "vull tornar a veure la Maria",
      "m'agradaria que tornéssim a quedar",
      "quedem un altre cop",
      "per què no tornem a quedar?",
      "vull fer-ho un altre cop",
      "la trobada va ser fantàstica, vull tornar a quedar",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "no vull tornar a quedar", "no vull tornar a veure-la",
      "no vull tornar a veure'l",
      "no tinc ganes de tornar a quedar",
      "una vegada és suficient", "no hi ha cap motiu per tornar a quedar",
      "no vull tornar a veure'ls",
      "no  vull  tornar  a  quedar",
      "no tornarem a quedar",
      "no m'agradaria tornar a veure-la",
      "no vull que tornem a quedar",
      "no m'agradaria que tornéssim a quedar",
      "prefereixo que no tornem a quedar",
      "prefereixo que no tornéssim a quedar",
      "la trobada va ser fantàstica, però prefereixo que no tornem a quedar",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("no vull tornar a veure la Maria", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("no vull tornar a veure la Maria", ["Joan"])).toBe(false);
    expect(againDeclineForCounterpart("no vull tornar a veure en Joan", ["Joan"])).toBe(true);
    expect(againDeclineForCounterpart("no vull tornar a veure la Núria", ["Núria"])).toBe(true);
    expect(againDeclineForCounterpart("no vull tornar a veure la Anna-Maria", ["Anna-Maria"])).toBe(true);
    expect(againDeclineForCounterpart("no vull tornar a quedar amb la Maria", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("no vull tornar a veure la Renée", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("vull tornar a veure la Maria", ["Maria"])).toBe(false);
    expect(againDeclineForCounterpart("no vull tornar a veure l'Anna", ["Anna"])).toBe(true);
    expect(againDeclineForCounterpart("no vull tornar a veure l'Anna", ["Joan"])).toBe(false);
    expect(againDeclineForCounterpart("no vull tornar a quedar amb l'Anna", ["Anna"])).toBe(true);
    expect(againDeclineForCounterpart("no vull tornar a quedar amb l'Anna", ["Joan"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["gràcies de nou", "neutral", false],
      ["gràcies", "neutral", false],
      ["moltes gràcies", "neutral", false],
      ["no estic segura de si vull tornar a veure-la", "neutral", false],
      ["no sé si vull tornar a quedar", "neutral", false],
      ["no sé si vull tornar a veure la Maria", "neutral", false],
      ["no estic segura de si vull tornar a veure l'Anna", "neutral", false],
      ["vull tornar a veure la sèrie", "neutral", false],
      ["vull tornar a veure el partit", "neutral", false],
      ["no vull tornar a veure la sèrie", "neutral", false],
      ["no sé si vull tornar a veure la sèrie", "neutral", false],
      ["vull tornar a veure les fotos", "neutral", false],
      ["no vull tornar a veure les fotos", "neutral", false],
      ["no sé si vull tornar a veure les fotos", "neutral", false],
      ["vull tornar a veure l'obra", "neutral", false],
      ["no vull tornar a veure l'obra", "neutral", false],
      ["no sé si vull tornar a veure l'obra", "neutral", false],
      ["vull tornar a veure el documental", "neutral", false],
      ["no vull tornar a veure el documental", "neutral", false],
      ["no sé si vull tornar a veure el documental", "neutral", false],
      ["no va ser avorrit", "neutral", false],
      ["la conversa no va ser avorrida", "neutral", false],
      ["ell no va ser maleducat", "neutral", false],
      ["no em vaig sentir incòmode", "neutral", false],
      ["no va ser incòmode", "neutral", false],
      ["la pel·lícula era avorrida", "neutral", false],
      ["el menjar era fantàstic", "neutral", false],
      ["feia bon temps", "neutral", false],
      ["el cambrer era maleducat", "neutral", false],
      ["vull tornar a veure la pel·lícula", "neutral", false],
      ["no vull tornar a veure la pel·lícula", "neutral", false],
      ["estic cansada", "neutral", false],
      ["un cafè més, si us plau", "neutral", false],
      ["ell arriba demà", "neutral", false],
      ["no ho sé", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["el sopar era fantàstic", "neutral", false],
      ["la trobada és demà a les set", "neutral", false],
      ["la pel·lícula era interessant", "neutral", false],
      ["la cadira era incòmoda", "neutral", false],
      ["it was great, gràcies", "positive", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
