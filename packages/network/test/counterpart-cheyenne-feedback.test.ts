import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Cheyenne counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "éma'xepėhéva'e",
      "épėhéva'e",
      "nápėhévetano",
      "héstó'anéstotse épėhéva'e",
      "héstó'anéstotse éma'xepėhéva'e",
      "néméhotatse",
      "námá'xeméhotatse",
      "hé'e éma'xepėhévahe",
      "hé'e épėhévahe",
      "hé'e épėhévahe",
      "hé'e éma'xepėhévahe",
      "éma'xepėhéva'e, néméhotatse",
      "nápėhévetano, héstó'anéstotse épėhéva'e",
      "hé'e épėhévahe, néméhotatse",
      "hé'e éma'xepėhévahe, nápėhévetano",
      "épėhéva'e, éma'xepėhéva'e",
      "éma'xepėhéva'e, námá'xeméhotatse",
      "héstó'anéstotse épėhéva'e, hé'e épėhévahe",
      "hé'e éma'xepėhévahe, néméhotatse",
      "néméhotatse, épėhéva'e",
      "námá'xeméhotatse, hé'e éma'xepėhévahe",
      "hé'e épėhévahe",
      "hé'e éma'xepėhévahe",
      "námá'xepėhévetano",
      "hé'e éma'xepėhévahe",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "náhávėsévetano",
      "hé'e étsėhe'kėstahe",
      "héstó'anéstotse ésáapėhéva'ėhe",
      "ésáapėhéva'ėhe",
      "hé'e ésáapėhévahehe",
      "násáaméhotatséhe",
      "hé'e ésáapėhévahehe",
      "náó'eta",
      "námá'xeó'eta",
      "náhávėsévetano",
      "námá'xehávėsévetano",
      "tsėhe'ke épėhéva'e",
      "násáapėhévetanóhe",
      "ésáamá'xepėhéva'ėhe",
      "ésáapėhéva'ėhe, náó'eta",
      "náhávėsévetano, héstó'anéstotse ésáapėhéva'ėhe",
      "námá'xeó'eta, náó'eta",
      "hé'e ésáapėhévahehe, násáaméhotatséhe",
      "tsėhe'ke épėhéva'e, hé'e étsėhe'kėstahe",
      "náó'eta, náhávėsévetano",
      "ésáamá'xepėhéva'ėhe, hé'e ésáapėhévahehe",
      "náhávėsévetano, héstó'anéstotse ésáapėhéva'ėhe",
      "hé'e ésáapėhévahehe, násáaméhotatséhe",
      "náó'eta, hé'e ésáapėhévahehe",
      "tsėhe'ke épėhéva'e, héstó'anéstotse ésáapėhéva'ėhe",
      "náó'eta, násáaméhotatséhe",
      "námá'xeó'eta, hé'e ésáapėhévahehe",
      "námá'xeó'eta, náhávėsévetano",
      "násáapėhévetanóhe, náhávėsévetano",
      "námá'xehávėsévetano, hé'e étsėhe'kėstahe",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "nêstaévâhósevóomâtse",
      "ná'évahósehó'hehéstó'ane",
      "ana nêstaévâhósevóomâtse",
      "ana marie nêstaévâhósevóomâtse",
      "ana ná'évahósehó'hehéstó'ane",
      "ana marie ná'évahósehó'hehéstó'ane",
      "ná'évahósehó'hehéstó'ane",
      "alpha-beta nêstaévâhósevóomâtse",
      "éma'xepėhéva'e, nêstaévâhósevóomâtse",
      "marko nêstaévâhósevóomâtse",
      "marko ná'évahósehó'hehéstó'ane",
      "násáa'ėstónéhe, naa nêstaévâhósevóomâtse",
      "náto'seévahóó'óhtse, nêstaévâhósevóomâtse",
      "hé'e ná'évahósehó'hehéstó'ane",
      "hé'e ná'évahósehó'hehéstó'ane",
      "éma'xepėhéva'e, nêstaévâhósevóomâtse",
      "nápėhévetano, nêstaévâhósevóomâtse",
      "josé nêstaévâhósevóomâtse",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "násáastaévahósevóomatséhe",
      "násáastaévahósevóomatséhe",
      "násáa'évahósehó'hehéstó'anéhe",
      "námá'xesáahó'hehéstó'anéhe",
      "násáa'évahósehó'hehéstó'anéhe",
      "hé'e  násáastaévahósevóomatséhe",
      "éma'xepėhéva'e, naa násáastaévahósevóomatséhe",
      "hé'e násáa'évahósehó'hehéstó'anéhe",
      "hé'e  násáa'évahósehó'hehéstó'anéhe",
      "éma'xepėhéva'e, naa násáastaévahósevóomatséhe",
      "náhávėsévetano, násáastaévahósevóomatséhe",
      "hé'e násáastaévahósevóomatséhe",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana násáastaévahósevóomatséhe", ["Ana"]), "ana násáastaévahósevóomatséhe").toBe(true);
    expect(againDeclineForCounterpart("ana násáastaévahósevóomatséhe", ["Marko"]), "ana násáastaévahósevóomatséhe").toBe(false);
    expect(againDeclineForCounterpart("marko násáastaévahósevóomatséhe", ["Marko"]), "marko násáastaévahósevóomatséhe").toBe(true);
    expect(againDeclineForCounterpart("ana násáa'évahósehó'hehéstó'anéhe", ["Ana"]), "ana násáa'évahósehó'hehéstó'anéhe").toBe(true);
    expect(againDeclineForCounterpart("ana marie násáastaévahósevóomatséhe", ["Ana Marie"]), "ana marie násáastaévahósevóomatséhe").toBe(true);
    expect(againDeclineForCounterpart("ana marie násáa'évahósehó'hehéstó'anéhe", ["Ana Marie"]), "ana marie násáa'évahósehó'hehéstó'anéhe").toBe(true);
    expect(againDeclineForCounterpart("ana marie násáa'évahósehó'hehéstó'anéhe", ["Ana"]), "ana marie násáa'évahósehó'hehéstó'anéhe").toBe(false);
    expect(againDeclineForCounterpart("marko násáa'évahósehó'hehéstó'anéhe", ["Marko"]), "marko násáa'évahósehó'hehéstó'anéhe").toBe(true);
    expect(againDeclineForCounterpart("ana násáa'évahósehó'hehéstó'anéhe", ["Marko"]), "ana násáa'évahósehó'hehéstó'anéhe").toBe(false);
    expect(againDeclineForCounterpart("josé násáastaévahósevóomatséhe", ["José"]), "josé násáastaévahósevóomatséhe").toBe(true);
    expect(againDeclineForCounterpart("josé násáastaévahósevóomatséhe", ["Jos"]), "josé násáastaévahósevóomatséhe").toBe(false);
    expect(againDeclineForCounterpart("josé násáastaévahósevóomatséhe", ["José"]), "josé násáastaévahósevóomatséhe").toBe(true);
    expect(againDeclineForCounterpart("robin násáastaévahósevóomatséhe", ["Robin"]), "robin násáastaévahósevóomatséhe").toBe(true);
    expect(againDeclineForCounterpart("robin násáastaévahósevóomatséhe", ["Rob"]), "robin násáastaévahósevóomatséhe").toBe(false);
    expect(againDeclineForCounterpart("jon násáastaévahósevóomatséhe", ["Jo"]), "jon násáastaévahósevóomatséhe").toBe(false);
    expect(againDeclineForCounterpart("ana nêstaévâhósevóomâtse", ["Ana"]), "ana nêstaévâhósevóomâtse").toBe(false);
    expect(againDeclineForCounterpart("tsėhésenėstsestȯtse násáastaévahósevóomatséhe", ["Ana"]), "tsėhésenėstsestȯtse násáastaévahósevóomatséhe").toBe(false);
    expect(againDeclineForCounterpart("náhko'éehe násáastaévahósevóomatséhe", ["Ana"]), "náhko'éehe násáastaévahósevóomatséhe").toBe(false);
    expect(againDeclineForCounterpart("násáastaévahósevóomatséhe", ["Ana"]), "násáastaévahósevóomatséhe").toBe(true);
    expect(againDeclineForCounterpart("marko násáastaévahósevóomatséhe", ["Ana"]), "marko násáastaévahósevóomatséhe").toBe(false);
    expect(againDeclineForCounterpart("násáa'ėstónéhe, ana nêstaévâhósevóomâtse", ["Ana"]), "násáa'ėstónéhe, ana nêstaévâhósevóomâtse").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta násáastaévahósevóomatséhe", ["Alpha-Beta"]), "alpha-beta násáastaévahósevóomatséhe").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta násáastaévahósevóomatséhe", ["Beta"]), "alpha-beta násáastaévahósevóomatséhe").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta násáastaévahósevóomatséhe", ["Alpha"]), "alpha-beta násáastaévahósevóomatséhe").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta násáa'évahósehó'hehéstó'anéhe", ["Alpha-Beta"]), "alpha-beta násáa'évahósehó'hehéstó'anéhe").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta násáa'évahósehó'hehéstó'anéhe", ["Beta"]), "alpha-beta násáa'évahósehó'hehéstó'anéhe").toBe(false);
    expect(againDeclineForCounterpart("ana  násáastaévahósevóomatséhe", ["Ana"]), "ana  násáastaévahósevóomatséhe").toBe(true);
    expect(againDeclineForCounterpart("náhko'éehe násáa'évahósehó'hehéstó'anéhe", ["Ana"]), "náhko'éehe násáa'évahósehó'hehéstó'anéhe").toBe(false);
    expect(againDeclineForCounterpart("ana násáastaévahósevóomatséhe", ["Ana", "Marko"]), "ana násáastaévahósevóomatséhe").toBe(true);
    expect(againDeclineForCounterpart("ana marie násáastaévahósevóomatséhe", ["Ana"]), "ana marie násáastaévahósevóomatséhe").toBe(false);
    expect(againDeclineForCounterpart("ného'éehe násáastaévahósevóomatséhe", ["Marko"]), "ného'éehe násáastaévahósevóomatséhe").toBe(false);
    expect(againDeclineForCounterpart("josé násáa'évahósehó'hehéstó'anéhe", ["José"]), "josé násáa'évahósehó'hehéstó'anéhe").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["náto'seévahóó'óhtse", "neutral", false],
      ["náto'seévahóó'óhtse", "neutral", false],
      ["néa'ėšemeno, náto'seévahóó'óhtse", "neutral", false],
      ["náto'seévahóó'óhtse, éma'xepėhéva'e", "positive", false],
      ["násáa'ėstónéhe, nêstaévâhósevóomâtse", "neutral", false],
      ["násáa'ėstónéhe ana nêstaévâhósevóomâtse", "neutral", false],
      ["násáa'ėstónéhe, ana nêstaévâhósevóomâtse", "neutral", false],
      ["nêstaévâhósevóomâtse, naa násáa'ėstónéhe", "neutral", false],
      ["násáa'ėstónéhe, naa nêstaévâhósevóomâtse", "neutral", true],
      ["násáa'ėstónéhe, naa ana nêstaévâhósevóomâtse", "neutral", true],
      ["tsėhésenėstsestȯtse épėhéva'e", "neutral", false],
      ["tsėhésenėstsestȯtse éma'xepėhéva'e", "neutral", false],
      ["tsėhésenėstsestȯtse ésáapėhéva'ėhe", "neutral", false],
      ["tsėhésenėstsestȯtse éma'xepėhéva'e", "neutral", false],
      ["kóhkonȯheo'o épėhéva'e", "neutral", false],
      ["kóhkonȯheo'o ésáapėhéva'ėhe", "neutral", false],
      ["éše'he éma'xepėhévahe", "neutral", false],
      ["éše'he ésáapėhévahehe", "neutral", false],
      ["hóohtsėstse épėhéva'e", "neutral", false],
      ["éše'he ésáapėhévahehe", "neutral", false],
      ["mȧhéó'o épėhéva'e", "neutral", false],
      ["hé'e kóhkonȯheo'o mȧhéó'o épėhéva'e", "neutral", false],
      ["hé'e kóhkonȯheo'o mȧhéó'o ésáapėhéva'ėhe", "neutral", false],
      ["hóohtsėstse ésáapėhéva'ėhe", "neutral", false],
      ["kóhkonȯheo'o épėhéva'e", "neutral", false],
      ["tsėhésenėstsestȯtse épėhéva'e", "neutral", false],
      ["hóohtsėstse épėhéva'e", "neutral", false],
      ["kóhkonȯheo'o ésáapėhéva'ėhe", "neutral", false],
      ["hóohtsėstse ésáapėhéva'ėhe", "neutral", false],
      ["éše'he ésáapėhévahehe", "neutral", false],
      ["tsėhésenėstsestȯtse nêstaévâhósevóomâtse", "neutral", false],
      ["hóohtsėstse ná'évahósehó'hehéstó'ane", "neutral", false],
      ["náhko'éehe nêstaévâhósevóomâtse", "neutral", false],
      ["ného'éehe nêstaévâhósevóomâtse", "neutral", false],
      ["náhko'éehe násáastaévahósevóomatséhe", "neutral", false],
      ["náhko'éehe násáa'évahósehó'hehéstó'anéhe", "neutral", false],
      ["násáahávėsévetanóhe", "neutral", false],
      ["ésáatsėhe'kėstahéhe", "neutral", false],
      ["pėhévevóonā'o", "neutral", false],
      ["pėhévevóonā'o mȧhéó'o", "neutral", false],
      ["haáahe", "neutral", false],
      ["épėhéva'e tséxho'ėhneto", "neutral", false],
      ["náto'seévahóó'óhtse", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
