import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Cree counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "mistahi miywâsin",
      "miywâsin",
      "nimiywêyihtên",
      "pîkiskwêwin miywâsin",
      "pîkiskwêwin mistahi miywâsin",
      "kisâkihitin",
      "mistahi kisâkihitin",
      "iskwêw mistahi miywâsiw",
      "iskwêw miywâsiw",
      "iskwêw miywâsiw",
      "iskwêw mistahi miywâsiw",
      "mistahi miywâsin, kisâkihitin",
      "nimiywêyihtên, pîkiskwêwin miywâsin",
      "iskwêw miywâsiw, kisâkihitin",
      "iskwêw mistahi miywâsiw, nimiywêyihtên",
      "miywâsin, mistahi miywâsin",
      "mistahi miywâsin, mistahi kisâkihitin",
      "pîkiskwêwin miywâsin, iskwêw miywâsiw",
      "iskwêw mistahi miywâsiw, kisâkihitin",
      "kisâkihitin, miywâsin",
      "mistahi kisâkihitin, iskwêw mistahi miywâsiw",
      "iskwêw miywâsiw",
      "iskwêw mistahi miywâsiw",
      "mistahi nimiywêyihtên",
      "iskwêw mistahi miywâsiw",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nipîkiskâtin",
      "iskwêw apisîsiw",
      "pîkiskwêwin namoya miywâsin",
      "namoya miywâsin",
      "iskwêw namoya miywâsiw",
      "namoya kisâkihitin",
      "iskwêw namoya miywâsiw",
      "nitâhkosin",
      "mistahi nitâhkosin",
      "nipîkiskâtin",
      "mistahi nipîkiskâtin",
      "apisîs miywâsin",
      "namoya nimiywêyihtên",
      "namoya mistahi miywâsin",
      "namoya miywâsin, nitâhkosin",
      "nipîkiskâtin, pîkiskwêwin namoya miywâsin",
      "mistahi nitâhkosin, nitâhkosin",
      "iskwêw namoya miywâsiw, namoya kisâkihitin",
      "apisîs miywâsin, iskwêw apisîsiw",
      "nitâhkosin, nipîkiskâtin",
      "namoya mistahi miywâsin, iskwêw namoya miywâsiw",
      "nipîkiskâtin, pîkiskwêwin namoya miywâsin",
      "iskwêw namoya miywâsiw, namoya kisâkihitin",
      "nitâhkosin, iskwêw namoya miywâsiw",
      "apisîs miywâsin, pîkiskwêwin namoya miywâsin",
      "nitâhkosin, namoya kisâkihitin",
      "mistahi nitâhkosin, iskwêw namoya miywâsiw",
      "mistahi nitâhkosin, nipîkiskâtin",
      "namoya nimiywêyihtên, nipîkiskâtin",
      "mistahi nipîkiskâtin, iskwêw apisîsiw",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "kika-wâpamitin kîhtwâm",
      "kîhtwâm ninôhtê-pîkiskwân",
      "ana kika-wâpamitin kîhtwâm",
      "ana marie kika-wâpamitin kîhtwâm",
      "ana kîhtwâm ninôhtê-pîkiskwân",
      "ana marie kîhtwâm ninôhtê-pîkiskwân",
      "kîhtwâm ninôhtê-pîkiskwân",
      "alpha-beta kika-wâpamitin kîhtwâm",
      "mistahi miywâsin, kika-wâpamitin kîhtwâm",
      "marko kika-wâpamitin kîhtwâm",
      "marko kîhtwâm ninôhtê-pîkiskwân",
      "namoya ninisitohtên, mâka kika-wâpamitin kîhtwâm",
      "mwêstas, kika-wâpamitin kîhtwâm",
      "iskwêw kîhtwâm ninôhtê-pîkiskwân",
      "iskwêw kîhtwâm ninôhtê-pîkiskwân",
      "mistahi miywâsin, kika-wâpamitin kîhtwâm",
      "nimiywêyihtên, kika-wâpamitin kîhtwâm",
      "josé kika-wâpamitin kîhtwâm",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "namoya kika-wâpamitin kîhtwâm",
      "namoya kika-wâpamitin kîhtwâm",
      "namoya kîhtwâm ninôhtê-pîkiskwân",
      "mistahi namoya ninôhtê-pîkiskwân",
      "namoya kîhtwâm ninôhtê-pîkiskwân",
      "namoya  kika-wâpamitin kîhtwâm",
      "mistahi miywâsin, mâka namoya kika-wâpamitin kîhtwâm",
      "iskwêw namoya kîhtwâm ninôhtê-pîkiskwân",
      "namoya  kîhtwâm ninôhtê-pîkiskwân",
      "mistahi miywâsin, mâka namoya kika-wâpamitin kîhtwâm",
      "nipîkiskâtin, namoya kika-wâpamitin kîhtwâm",
      "iskwêw namoya kika-wâpamitin kîhtwâm",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana namoya kika-wâpamitin kîhtwâm", ["Ana"]), "ana namoya kika-wâpamitin kîhtwâm").toBe(true);
    expect(againDeclineForCounterpart("ana namoya kika-wâpamitin kîhtwâm", ["Marko"]), "ana namoya kika-wâpamitin kîhtwâm").toBe(false);
    expect(againDeclineForCounterpart("marko namoya kika-wâpamitin kîhtwâm", ["Marko"]), "marko namoya kika-wâpamitin kîhtwâm").toBe(true);
    expect(againDeclineForCounterpart("ana namoya kîhtwâm ninôhtê-pîkiskwân", ["Ana"]), "ana namoya kîhtwâm ninôhtê-pîkiskwân").toBe(true);
    expect(againDeclineForCounterpart("ana marie namoya kika-wâpamitin kîhtwâm", ["Ana Marie"]), "ana marie namoya kika-wâpamitin kîhtwâm").toBe(true);
    expect(againDeclineForCounterpart("ana marie namoya kîhtwâm ninôhtê-pîkiskwân", ["Ana Marie"]), "ana marie namoya kîhtwâm ninôhtê-pîkiskwân").toBe(true);
    expect(againDeclineForCounterpart("ana marie namoya kîhtwâm ninôhtê-pîkiskwân", ["Ana"]), "ana marie namoya kîhtwâm ninôhtê-pîkiskwân").toBe(false);
    expect(againDeclineForCounterpart("marko namoya kîhtwâm ninôhtê-pîkiskwân", ["Marko"]), "marko namoya kîhtwâm ninôhtê-pîkiskwân").toBe(true);
    expect(againDeclineForCounterpart("ana namoya kîhtwâm ninôhtê-pîkiskwân", ["Marko"]), "ana namoya kîhtwâm ninôhtê-pîkiskwân").toBe(false);
    expect(againDeclineForCounterpart("josé namoya kika-wâpamitin kîhtwâm", ["José"]), "josé namoya kika-wâpamitin kîhtwâm").toBe(true);
    expect(againDeclineForCounterpart("josé namoya kika-wâpamitin kîhtwâm", ["Jos"]), "josé namoya kika-wâpamitin kîhtwâm").toBe(false);
    expect(againDeclineForCounterpart("josé namoya kika-wâpamitin kîhtwâm", ["José"]), "josé namoya kika-wâpamitin kîhtwâm").toBe(true);
    expect(againDeclineForCounterpart("robin namoya kika-wâpamitin kîhtwâm", ["Robin"]), "robin namoya kika-wâpamitin kîhtwâm").toBe(true);
    expect(againDeclineForCounterpart("robin namoya kika-wâpamitin kîhtwâm", ["Rob"]), "robin namoya kika-wâpamitin kîhtwâm").toBe(false);
    expect(againDeclineForCounterpart("jon namoya kika-wâpamitin kîhtwâm", ["Jo"]), "jon namoya kika-wâpamitin kîhtwâm").toBe(false);
    expect(againDeclineForCounterpart("ana kika-wâpamitin kîhtwâm", ["Ana"]), "ana kika-wâpamitin kîhtwâm").toBe(false);
    expect(againDeclineForCounterpart("nêhiyawêwin namoya kika-wâpamitin kîhtwâm", ["Ana"]), "nêhiyawêwin namoya kika-wâpamitin kîhtwâm").toBe(false);
    expect(againDeclineForCounterpart("nikâwiy namoya kika-wâpamitin kîhtwâm", ["Ana"]), "nikâwiy namoya kika-wâpamitin kîhtwâm").toBe(false);
    expect(againDeclineForCounterpart("namoya kika-wâpamitin kîhtwâm", ["Ana"]), "namoya kika-wâpamitin kîhtwâm").toBe(true);
    expect(againDeclineForCounterpart("marko namoya kika-wâpamitin kîhtwâm", ["Ana"]), "marko namoya kika-wâpamitin kîhtwâm").toBe(false);
    expect(againDeclineForCounterpart("namoya ninisitohtên, ana kika-wâpamitin kîhtwâm", ["Ana"]), "namoya ninisitohtên, ana kika-wâpamitin kîhtwâm").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta namoya kika-wâpamitin kîhtwâm", ["Alpha-Beta"]), "alpha-beta namoya kika-wâpamitin kîhtwâm").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta namoya kika-wâpamitin kîhtwâm", ["Beta"]), "alpha-beta namoya kika-wâpamitin kîhtwâm").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta namoya kika-wâpamitin kîhtwâm", ["Alpha"]), "alpha-beta namoya kika-wâpamitin kîhtwâm").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta namoya kîhtwâm ninôhtê-pîkiskwân", ["Alpha-Beta"]), "alpha-beta namoya kîhtwâm ninôhtê-pîkiskwân").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta namoya kîhtwâm ninôhtê-pîkiskwân", ["Beta"]), "alpha-beta namoya kîhtwâm ninôhtê-pîkiskwân").toBe(false);
    expect(againDeclineForCounterpart("ana  namoya kika-wâpamitin kîhtwâm", ["Ana"]), "ana  namoya kika-wâpamitin kîhtwâm").toBe(true);
    expect(againDeclineForCounterpart("nikâwiy namoya kîhtwâm ninôhtê-pîkiskwân", ["Ana"]), "nikâwiy namoya kîhtwâm ninôhtê-pîkiskwân").toBe(false);
    expect(againDeclineForCounterpart("ana namoya kika-wâpamitin kîhtwâm", ["Ana", "Marko"]), "ana namoya kika-wâpamitin kîhtwâm").toBe(true);
    expect(againDeclineForCounterpart("ana marie namoya kika-wâpamitin kîhtwâm", ["Ana"]), "ana marie namoya kika-wâpamitin kîhtwâm").toBe(false);
    expect(againDeclineForCounterpart("nôhtâwiy namoya kika-wâpamitin kîhtwâm", ["Marko"]), "nôhtâwiy namoya kika-wâpamitin kîhtwâm").toBe(false);
    expect(againDeclineForCounterpart("josé namoya kîhtwâm ninôhtê-pîkiskwân", ["José"]), "josé namoya kîhtwâm ninôhtê-pîkiskwân").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["mwêstas", "neutral", false],
      ["ekosi mâka", "neutral", false],
      ["kinanâskomitin, mwêstas", "neutral", false],
      ["mwêstas, mistahi miywâsin", "positive", false],
      ["namoya ninisitohtên, kika-wâpamitin kîhtwâm", "neutral", false],
      ["namoya ninisitohtên ana kika-wâpamitin kîhtwâm", "neutral", false],
      ["namoya ninisitohtên, ana kika-wâpamitin kîhtwâm", "neutral", false],
      ["kika-wâpamitin kîhtwâm, mâka namoya ninisitohtên", "neutral", false],
      ["namoya ninisitohtên, mâka kika-wâpamitin kîhtwâm", "neutral", true],
      ["namoya ninisitohtên, mâka ana kika-wâpamitin kîhtwâm", "neutral", true],
      ["nêhiyawêwin miywâsin", "neutral", false],
      ["nêhiyawêwin mistahi miywâsin", "neutral", false],
      ["nêhiyawêwin namoya miywâsin", "neutral", false],
      ["nêhiyawêwin mistahi miywâsin", "neutral", false],
      ["pahkwêsikan miywâsin", "neutral", false],
      ["pahkwêsikan namoya miywâsin", "neutral", false],
      ["pîsim mistahi miywâsiw", "neutral", false],
      ["pîsim namoya miywâsiw", "neutral", false],
      ["wâpakonîw miywâsin", "neutral", false],
      ["pîsim namoya miywâsiw", "neutral", false],
      ["wâskahikan miywâsin", "neutral", false],
      ["iskwêw pahkwêsikan wâskahikan miywâsin", "neutral", false],
      ["iskwêw pahkwêsikan wâskahikan namoya miywâsin", "neutral", false],
      ["wâpakonîw namoya miywâsin", "neutral", false],
      ["pahkwêsikan miywâsin", "neutral", false],
      ["nêhiyawêwin miywâsin", "neutral", false],
      ["wâpakonîw miywâsin", "neutral", false],
      ["pahkwêsikan namoya miywâsin", "neutral", false],
      ["wâpakonîw namoya miywâsin", "neutral", false],
      ["pîsim namoya miywâsiw", "neutral", false],
      ["nêhiyawêwin kika-wâpamitin kîhtwâm", "neutral", false],
      ["wâpakonîw kîhtwâm ninôhtê-pîkiskwân", "neutral", false],
      ["nikâwiy kika-wâpamitin kîhtwâm", "neutral", false],
      ["nôhtâwiy kika-wâpamitin kîhtwâm", "neutral", false],
      ["nikâwiy namoya kika-wâpamitin kîhtwâm", "neutral", false],
      ["nikâwiy namoya kîhtwâm ninôhtê-pîkiskwân", "neutral", false],
      ["namoya nipîkiskâtin", "neutral", false],
      ["namoya apisîsiw", "neutral", false],
      ["kîkisêpâ miywâsin", "neutral", false],
      ["kîkisêpâ wâskahikan", "neutral", false],
      ["tânisi", "neutral", false],
      ["nimiywêyihtên ka-kî-nakiskâtân", "neutral", false],
      ["mwêstas", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
