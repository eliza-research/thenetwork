import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Estonian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "ta meeldis mulle väga", "kohtumine oli tore",
      "kohtumine oli väga tore", "vestlus oli huvitav",
      "oli väga tore", "ta on väga tore",
      "meie vahel oli keemia", "temaga oli lihtne rääkida",
      "naersime palju", "veetsime toredalt aega",
      "meil on palju ühist", "ta on väga sõbralik",
      "ta on huvitav", "oli tore tuttavaks saada",
      "kõik läks väga hästi", "veetsime hästi aega",
      "oli lõbus", "õhtu oli imeline",
      "ta on väga armas", "nad on väga toredad",
      "vestlused olid huvitavad", "kohtumine oli lahe",
      "nautisin seda väga", "mulle väga meeldis",
      "ta on väga naljakas",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "keemiat ei olnud", "polnud keemiat",
      "meil pole midagi ühist", "meil pole palju ühist",
      "ta pole minu tüüp", "ta ei ole minu tüüp",
      "ta ei meeldinud mulle", "mulle ei meeldinud",
      "ma ei nautinud", "kohtumine oli igav",
      "vestlus oli igav", "ta oli väga igav",
      "tundsin end ebamugavalt", "oli ebamugav",
      "ta oli ebaviisakas", "käitus ebaviisakalt",
      "ta oli külm", "kohtumine oli kohutav",
      "oli kohutav", "ta on imelik",
      "imelik õhkkond", "ei olnud midagi erilist",
      "läks väga halvasti", "polnud lõbus",
      "ebameeldiv kogemus", "oli igav",
      "me ei klappinud", "ta on väga imelik",
      "ei olnud tore", "mingit keemiat ei olnud",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "tahaksin uuesti kohtuda", "tahan teda uuesti näha",
      "tahan neid uuesti näha", "kohtume uuesti",
      "loodan, et kohtume uuesti",
      "loodan uuesti kohtuda",
      "tahan uuesti Annaga kohtuda",
      "tahan uuesti kohtuda Annaga",
      "tahan uuesti kohtuda",
      "tahan seda korrata",
      "kohtumine oli tore, tahan uuesti kohtuda",
      "tahaksin veel kord kohtuda",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ei taha uuesti kohtuda", "ei taha teda enam näha",
      "ei taha neid enam näha",
      "ei taha teist kohtumist",
      "ühest korrast piisab", "pole mõtet uuesti kohtuda",
      "ei taha enam kohtuda",
      "ei  taha  uuesti  kohtuda",
      "enam ei taha kohtuda",
      "ei tahaks uuesti kohtuda",
      "ei taha veel kord kohtuda",
      "ei taha seda korrata",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ei taha enam Annaga kohtuda", ["Anna"])).toBe(true);
    expect(againDeclineForCounterpart("ei taha enam Annaga kohtuda", ["Jaan"])).toBe(false);
    expect(againDeclineForCounterpart("ei taha enam Jaaniga kohtuda", ["Jaan"])).toBe(true);
    expect(againDeclineForCounterpart("ei taha uuesti kohtuda Annaga", ["Anna"])).toBe(true);
    expect(againDeclineForCounterpart("ei taha uuesti Mariaga kohtuda", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ei taha uuesti Reneed näha", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("ei taha uuesti Annat näha", ["Anna"])).toBe(true);
    expect(againDeclineForCounterpart("ei taha uuesti Annat näha", ["Jaan"])).toBe(false);
    expect(againDeclineForCounterpart("ei tahaks uuesti Annaga kohtuda", ["Anna"])).toBe(true);
    expect(againDeclineForCounterpart("ei taha uuesti Jaani näha", ["Jaan"])).toBe(true);
    expect(againDeclineForCounterpart("ei taha uuesti Jaani näha", ["Anna"])).toBe(false);
    expect(againDeclineForCounterpart("ei taha enam Martiga kohtuda", ["Mart"])).toBe(true);
    expect(againDeclineForCounterpart("ei taha uuesti Marti näha", ["Mart"])).toBe(true);
    expect(againDeclineForCounterpart("tahan uuesti Annaga kohtuda", ["Anna"])).toBe(false);
    expect(againDeclineForCounterpart("ei taha filmi uuesti vaadata", ["Anna"])).toBe(false);
  });

  test("a hedged bare repeat is not a yes, the bare repeat still is", () => {
    const hedged = [
      "pole kindel, kas kohtume uuesti",
      "pole kindel kas kohtume uuesti",
      "ei tea, kas kohtume uuesti",
      "ei ole kindel, kas kohtume uuesti",
      "pole kindel, kas kohtume veel kord",
      "võib-olla kohtume uuesti",
      "võib-olla kohtume veel kord",
      "võib-olla tahaksin uuesti kohtuda",
      "võib-olla tahan teda uuesti näha",
      "võib-olla tahan veel kord kohtuda",
    ];
    for (const sample of hedged) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(feedbackOf(sample).sentiment, sample).toBe("neutral");
    }
    expect(feedbackOf("kohtume uuesti").again).toBe(true);
    expect(feedbackOf("loodan, et kohtume uuesti").again).toBe(true);
  });

  test("every repeat adverb declines only the named counterpart, either order", () => {
    for (const adverb of ["enam", "uuesti", "veel kord"]) {
      for (const sample of [
        `ei taha ${adverb} Annaga kohtuda`,
        `ei taha ${adverb} kohtuda Annaga`,
        `ei taha ${adverb} Annat näha`,
      ]) {
        expect(againDeclineForCounterpart(sample, ["Anna"]), sample).toBe(true);
        expect(againDeclineForCounterpart(sample, ["Jaan"]), sample).toBe(false);
        expect(feedbackOf(sample).again, sample).toBe(false);
      }
    }
    expect(againDeclineForCounterpart("ei tahaks enam kohtuda Annaga", ["Anna"])).toBe(true);
    expect(againDeclineForCounterpart("ei tahaks enam kohtuda Annaga", ["Jaan"])).toBe(false);
  });

  test("unrelated objects stay unread in adjective, like and dislike shapes", () => {
    const unrelated = [
      "kohv oli tore", "kohv oli väga tore", "kohv oli hea",
      "muusika oli igav", "muusika oli tore",
      "koht oli tore", "koht oli ebamugav",
      "tool oli tore", "kelner oli igav",
      "ilm oli tore", "ilm oli igav",
      "meri oli ilus", "muuseum oli huvitav",
      "mulle ei meeldinud muusika", "mulle ei meeldinud koht",
      "mulle ei meeldinud meri", "mulle ei meeldinud muuseum",
      "mulle ei meeldinud ilm", "mulle ei meeldinud tool",
      "mulle ei meeldinud kelner",
      "mulle meeldis kohv", "mulle meeldis muusika",
      "mulle väga meeldis muusika", "mulle meeldis väga kohv",
      "kohv meeldis mulle", "muusika meeldis mulle väga",
      "film meeldis mulle",
    ];
    for (const sample of unrelated) {
      expect(feedbackOf(sample).sentiment, sample).toBe("neutral");
      expect(feedbackOf(sample).again, sample).toBe(false);
    }
    // The person-shaped controls still read.
    expect(feedbackOf("ta meeldis mulle väga").sentiment).toBe("positive");
    expect(feedbackOf("mulle ei meeldinud").sentiment).toBe("negative");
    expect(feedbackOf("kohtumine oli tore").sentiment).toBe("positive");
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["veel kord aitäh", "neutral", false],
      ["aitäh veel kord", "neutral", false],
      ["suur aitäh", "neutral", false],
      ["aitäh", "neutral", false],
      ["pole kindel, kas tahan uuesti kohtuda", "neutral", false],
      ["ei tea, kas tahan teda uuesti näha", "neutral", false],
      ["ei tea, kas tahaksin uuesti kohtuda", "neutral", false],
      ["pole kindel, kas tahaksin veel kord kohtuda", "neutral", false],
      ["võib-olla tahan uuesti kohtuda", "neutral", false],
      ["ei tea, kas tahan seda korrata", "neutral", false],
      ["Mulle väga meeldis toit.", "neutral", false],
      ["Mulle vaga meeldis toit.", "neutral", false],
      ["mulle meeldis film", "neutral", false],
      ["ei olnud igav", "neutral", false],
      ["vestlus ei olnud igav", "neutral", false],
      ["ta ei olnud ebaviisakas", "neutral", false],
      ["ei tundnud end ebamugavalt", "neutral", false],
      ["polnud ebamugav", "neutral", false],
      ["film oli igav", "neutral", false],
      ["toit oli väga hea", "neutral", false],
      ["ilm oli hea", "neutral", false],
      ["kelner oli ebaviisakas", "neutral", false],
      ["tahan filmi uuesti vaadata", "neutral", false],
      ["ei taha filmi uuesti vaadata", "neutral", false],
      ["olen väsinud", "neutral", false],
      ["veel üks kohv, palun", "neutral", false],
      ["ta saabub homme", "neutral", false],
      ["ei tea", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["õhtusöök oli tore", "neutral", false],
      ["kohtumine homme kell seitse", "neutral", false],
      ["film oli huvitav", "neutral", false],
      ["tool oli ebamugav", "neutral", false],
      ["it was great, aitäh", "positive", false],
      ["mulle ei meeldinud toit", "neutral", false],
      ["ta pole imelik", "neutral", false],
      ["tahan filmi uuesti näha", "neutral", false],
      ["ei taha filmi uuesti näha", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });

  test("conditional repeat, bare decline and two-word names read like their siblings", () => {
    // The conditional is symmetric: pronoun, named and repeat rows
    // all take tahaksin/tahaks, not just "tahaksin uuesti kohtuda".
    for (const sample of [
      "tahaksin teda uuesti näha", "tahaksin neid uuesti näha",
      "tahaksin Annat uuesti näha", "tahaks Annat uuesti näha",
      "tahaksin uuesti Annaga kohtuda", "tahaksin uuesti kohtuda Annaga",
      "tahaksin temaga uuesti kohtuda", "tahaksin seda korrata",
    ]) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
    // A hedged conditional is still not a yes.
    expect(feedbackOf("võib-olla tahaksin teda uuesti näha").again).toBe(false);
    expect(feedbackOf("pole kindel, kas tahaksin teda uuesti näha").again).toBe(false);
    expect(feedbackOf("tahaksin filmi uuesti vaadata").again).toBe(false);
    // The bare refusal declines with no repeat adverb at all.
    for (const sample of [
      "ei taha kohtuda", "ei tahaks kohtuda",
      "ei taha teda näha", "ei taha neid näha", "ei tahaks teda näha",
      "ei taha temaga kohtuda", "ei taha kohtuda temaga",
    ]) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
    // A bare named decline still declines only that counterpart.
    for (const sample of [
      "ei taha Annaga kohtuda", "ei taha kohtuda Annaga", "ei taha Annat näha",
    ]) {
      expect(againDeclineForCounterpart(sample, ["Anna"]), sample).toBe(true);
      expect(againDeclineForCounterpart(sample, ["Jaan"]), sample).toBe(false);
    }
    // Two-word names: only the second word inflects, and only the
    // full name on file fires.
    for (const sample of [
      "ei taha Anna Mariaga kohtuda", "ei taha enam Anna Mariaga kohtuda",
      "ei taha kohtuda Anna Mariaga", "ei taha Anna Mariat näha",
    ]) {
      expect(againDeclineForCounterpart(sample, ["Anna Maria"]), sample).toBe(true);
      expect(againDeclineForCounterpart(sample, ["Jaan"]), sample).toBe(false);
      expect(againDeclineForCounterpart(sample, ["Maria"]), sample).toBe(false);
    }
    expect(feedbackOf("tahaksin uuesti Anna Mariaga kohtuda").again).toBe(true);
    expect(feedbackOf("tahaksin Anna Mariat uuesti näha").again).toBe(true);
    // A film is still never a counterpart, bare or not.
    expect(againDeclineForCounterpart("ei taha filmi näha", [])).toBe(false);
    expect(feedbackOf("ei taha filmi näha").again).toBe(false);
  });
});
