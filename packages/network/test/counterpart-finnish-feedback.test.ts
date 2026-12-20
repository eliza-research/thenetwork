import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Finnish counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "pidin hänestä todella paljon", "tapaaminen oli mahtava",
      "tapaaminen oli todella mukava", "keskustelu oli kiinnostava",
      "oli todella mahtavaa", "todella mukava",
      "tulimme hyvin toimeen", "sovimme hyvin yhteen",
      "meillä oli kemiaa",
      "helppo puhua hänen kanssaan", "nauroimme paljon",
      "viihdyin hyvin", "meillä on paljon yhteistä",
      "hän on mukava", "hän on todella hauska",
      "hän on kiinnostava", "oli ilo tutustua",
      "kaikki meni hyvin", "meillä oli hauskaa",
      "pidin tapaamisesta", "ilta oli ihana",
      "hän on sympaattinen", "he ovat mukavia",
      "tapaamiset olivat mahtavia", "keskustelut olivat kiinnostavia",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
      // Praise alone is not a repeat request.
      expect(feedbackOf(sample).again, sample).toBe(false);
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ei ollut kemiaa", "ei kemiaa",
      "emme sopineet yhteen", "ei mitään yhteistä",
      "vähän yhteistä", "ei minun tyyppini",
      "ei minulle sopiva", "en pitänyt",
      "en pitänyt tapaamisesta", "en viihtynyt",
      "tapaaminen oli tylsä", "keskustelu oli tylsä",
      "hän oli todella tylsä", "tuntui epämukavalta",
      "oli epämukavaa", "oli kiusallista",
      "tuntui kiusalliselta", "hän oli epäkohtelias",
      "käyttäytyi epäkohteliaasti", "hän oli kylmä",
      "tapaaminen oli kamala", "oli kamalaa",
      "hän oli outo", "outo tunnelma",
      "ihan ok", "ei mitään erityistä",
      "kaikki meni pieleen", "ei ollut hauskaa",
      "epämiellyttävä kokemus",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "haluaisin tavata uudelleen", "haluan tavata taas",
      "haluaisin tavata hänet uudelleen", "tavataan uudelleen",
      "tavataan taas", "toivon, että tapaamme uudelleen",
      "tapaamme uudelleen", "haluaisin nähdä hänet uudelleen",
      "näkisin hänet mielelläni uudelleen",
      "haluaisin tavata Mariaa uudelleen",
      "haluan nähdä hänet uudelleen",
      "tapaaminen oli mahtava, haluaisin tavata uudelleen",
      "haluaisin tavata uudestaan", "tavataan uudestaan",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "en halua tavata uudelleen", "en halua tavata taas",
      "en haluaisi tavata uudelleen", "en halua nähdä häntä uudelleen",
      "en halua enää tavata", "kerta riitti",
      "ei ole järkeä tavata uudelleen",
      "en halua tavata häntä uudelleen",
      "en  halua  tavata  uudelleen",
      "emme halua tavata uudelleen",
      "en halua nähdä häntä enää",
      "en halua enää nähdä häntä",
      "en halua nähdä enää häntä",
      "en halua tavata häntä enää",
      "en halua enää tavata häntä",
      "en halua tavata enää häntä",
      "en halua nähdä enää",
      "en halua tavata enää",
      "en haluaisi nähdä häntä enää",
      "emme halua nähdä häntä enää",
      "en halua tavata hänen kanssa enää",
      // "ketään" (anyone) in the object slot declines generically.
      "en halua tavata ketään uudelleen",
      "en halua nähdä ketään uudelleen",
      "en halua tavata ketään enää",
      "en halua enää tavata ketään",
      "en halua tavata enää ketään",
      "en haluaisi tavata ketään taas",
      "emme halua nähdä ketään enää",
      "en halua tavata ketäänkään uudelleen",
      "en halua tavata kenenkään kanssa uudelleen",
      "en halua tavata yhtään ketään uudelleen",
      "ei ole järkeä tavata ketään uudelleen",
      // An adverb or pronoun in the object slot is not a name.
      "en halua tavata huomenna uudelleen",
      "en halua tavata tänään uudelleen",
      "en halua tavata häntä huomenna uudelleen",
      "en halua tavata huomenna häntä uudelleen",
      "en halua tavata sinua uudelleen",
      "en halua tavata perjantaina uudelleen",
      "en halua tavata ensi viikolla uudelleen",
      "en halua tavata uudestaan",
      "en halua nähdä häntä uudestaan",
      "en halua enää koskaan tavata häntä",
      "en halua tavata häntä enää koskaan",
      "en halua huomenna tavata ketään uudelleen",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
      // A generic decline registers against the counterpart on file.
      expect(againDeclineForCounterpart(sample, ["Maria"]), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("en halua tavata Mariaa uudelleen", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("en halua tavata Mariaa uudelleen", ["Juhani"])).toBe(false);
    expect(againDeclineForCounterpart("en halua tavata Juhania uudelleen", ["Juhani"])).toBe(true);
    expect(againDeclineForCounterpart("en halua nähdä Pekkaa uudelleen", ["Pekka"])).toBe(true);
    expect(againDeclineForCounterpart("en halua tavata Päiviä uudelleen", ["Päivi"])).toBe(true);
    expect(againDeclineForCounterpart("en halua tavata uudelleen Marian kanssa", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("en halua tavata Renéeä uudelleen", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("haluaisin tavata Mariaa uudelleen", ["Maria"])).toBe(false);
    expect(againDeclineForCounterpart("en halua nähdä Mariaa enää", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("en halua nähdä Mariaa enää", ["Juhani"])).toBe(false);
    expect(againDeclineForCounterpart("en halua enää tavata Mariaa", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("en halua tavata enää Mariaa", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("en halua tavata Marian kanssa enää", ["Maria"])).toBe(true);
    // An adverb around the name does not turn it generic or lose it.
    expect(againDeclineForCounterpart("en halua tavata huomenna Mariaa uudelleen", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("en halua tavata huomenna Mariaa uudelleen", ["Juhani"])).toBe(false);
    expect(againDeclineForCounterpart("en halua tavata Mariaa huomenna uudelleen", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("en halua tavata Mariaa huomenna uudelleen", ["Juhani"])).toBe(false);
    expect(againDeclineForCounterpart("en halua tavata huomenna Marian kanssa uudelleen", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("en halua tavata huomenna Marian kanssa uudelleen", ["Juhani"])).toBe(false);
    // A hedge naming the counterpart is not a decline of her.
    expect(againDeclineForCounterpart("en ole varma, haluanko tavata Mariaa uudestaan", ["Maria"])).toBe(false);
  });

  test("praise with an enää decline keeps sentiment, drops again", () => {
    const sample = "meillä oli kemiaa, mutta en halua nähdä häntä enää";
    expect(feedbackOf(sample).sentiment).toBe("positive");
    expect(feedbackOf(sample).again).toBe(false);
    expect(againDeclineForCounterpart(sample, [])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["kiitos taas", "neutral", false],
      ["kiitos", "neutral", false],
      ["kiitos paljon", "neutral", false],
      ["en ole varma, haluanko tavata uudelleen", "neutral", false],
      ["en tiedä, haluanko tavata uudelleen", "neutral", false],
      ["ei ollut tylsää", "neutral", false],
      ["keskustelu ei ollut tylsää", "neutral", false],
      ["hän ei ollut epäkohtelias", "neutral", false],
      ["ei tuntunut epämukavalta", "neutral", false],
      ["ei ollut kiusallista", "neutral", false],
      ["elokuva oli tylsä", "neutral", false],
      ["ruoka oli mahtavaa", "neutral", false],
      ["sää oli mahtava", "neutral", false],
      ["tarjoilija oli epäkohtelias", "neutral", false],
      ["haluaisin nähdä elokuvan uudelleen", "neutral", false],
      ["haluan nähdä elokuvan uudelleen", "neutral", false],
      ["olen väsynyt", "neutral", false],
      ["vielä yksi kahvi, kiitos", "neutral", false],
      ["hän saapuu huomenna", "neutral", false],
      ["en tiedä", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["illallinen oli mahtava", "neutral", false],
      ["tapaaminen on huomenna seitsemältä", "neutral", false],
      ["elokuva oli kiinnostava", "neutral", false],
      ["tuoli oli epämukava", "neutral", false],
      ["it was great, kiitos", "positive", false],
      ["kiitos uudestaan", "neutral", false],
      // Hedge + named counterpart + "uudestaan": neutral, no
      // again, and (via the loop below) no decline for Maria.
      ["en ole varma, haluanko tavata Mariaa uudestaan", "neutral", false],
      ["en tiedä, haluanko tavata Mariaa uudestaan", "neutral", false],
      ["en ole ihan varma, haluanko tavata Mariaa uudestaan", "neutral", false],
      ["en ole varma, haluanko nähdä Mariaa uudestaan", "neutral", false],
      ["haluan nähdä elokuvan uudestaan", "neutral", false],
      // A bare time adverb is scheduling, not a decline.
      ["en halua tavata huomenna", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
      expect(againDeclineForCounterpart(sample, ["Maria"]), sample).toBe(false);
    }
  });
});
