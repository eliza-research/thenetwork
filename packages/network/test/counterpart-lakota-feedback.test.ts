import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Lakota counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "líla wašté",
      "wašté",
      "iyómakhipi",
      "wóglaka waštéwalake",
      "wóglaka líla waštéwalake",
      "waštéwalake",
      "líla waštéwalake",
      "wíŋyaŋ líla wašté",
      "wíŋyaŋ wašté",
      "wíŋyaŋ čhaŋté wašté",
      "wíŋyaŋ čhaŋté líla wašté",
      "líla wašté, waštéwalake",
      "iyómakhipi, wóglaka waštéwalake",
      "wíŋyaŋ čhaŋté wašté, waštéwalake",
      "wíŋyaŋ líla wašté, iyómakhipi",
      "wašté, líla wašté",
      "líla wašté, líla waštéwalake",
      "wóglaka waštéwalake, wíŋyaŋ čhaŋté wašté",
      "wíŋyaŋ líla wašté, waštéwalake",
      "waštéwalake, wašté",
      "líla waštéwalake, wíŋyaŋ líla wašté",
      "wíŋyaŋ čhaŋté wašté",
      "wíŋyaŋ čhaŋté líla wašté",
      "líla iyómakhipi",
      "wíŋyaŋ líla wašté",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "čhaŋté šiča",
      "wíŋyaŋ čík'ala",
      "wóglaka waštéwalake šni",
      "wašté šni",
      "wíŋyaŋ wašté šni",
      "waštéwalake šni",
      "wíŋyaŋ líla wašté šni",
      "taŋyáŋ waúŋ šni",
      "líla taŋyáŋ waúŋ šni",
      "šiča",
      "líla šiča",
      "čík'ala wašté",
      "iyómakhipi šni",
      "líla wašté šni",
      "wašté šni, taŋyáŋ waúŋ šni",
      "čhaŋté šiča, wóglaka waštéwalake šni",
      "líla taŋyáŋ waúŋ šni, taŋyáŋ waúŋ šni",
      "wíŋyaŋ líla wašté šni, waštéwalake šni",
      "čík'ala wašté, wíŋyaŋ čík'ala",
      "taŋyáŋ waúŋ šni, čhaŋté šiča",
      "líla wašté šni, wíŋyaŋ wašté šni",
      "šiča, wóglaka waštéwalake šni",
      "wíŋyaŋ wašté šni, waštéwalake šni",
      "taŋyáŋ waúŋ šni, wíŋyaŋ wašté šni",
      "čík'ala wašté, wóglaka waštéwalake šni",
      "taŋyáŋ waúŋ šni, waštéwalake šni",
      "líla taŋyáŋ waúŋ šni, wíŋyaŋ wašté šni",
      "líla taŋyáŋ waúŋ šni, čhaŋté šiča",
      "iyómakhipi šni, čhaŋté šiča",
      "líla šiča, wíŋyaŋ čík'ala",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "tókša akhé waŋčhíŋyaŋkiŋ kte",
      "akhé wačhíŋ",
      "ana tókša akhé waŋčhíŋyaŋkiŋ kte",
      "ana marie tókša akhé waŋčhíŋyaŋkiŋ kte",
      "ana akhé wóglaka wačhíŋ",
      "ana marie akhé wóglaka wačhíŋ",
      "akhé wačhíŋ",
      "alpha-beta tókša akhé waŋčhíŋyaŋkiŋ kte",
      "líla wašté, tókša akhé waŋčhíŋyaŋkiŋ kte",
      "marko tókša akhé waŋčhíŋyaŋkiŋ kte",
      "marko akhé wóglaka wačhíŋ",
      "owákaȟniǧe šni, eyáš tókša akhé waŋčhíŋyaŋkiŋ kte",
      "tókša akhé, tókša akhé waŋčhíŋyaŋkiŋ kte",
      "wíŋyaŋ akhé wóglaka wačhíŋ",
      "wíŋyaŋ akhé wóglaka wačhíŋ",
      "líla wašté, tókša akhé waŋčhíŋyaŋkiŋ kte",
      "iyómakhipi, tókša akhé waŋčhíŋyaŋkiŋ kte",
      "josé tókša akhé waŋčhíŋyaŋkiŋ kte",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "tókša akhé waŋčhíŋyaŋke šni kte",
      "tókša akhé waŋčhíŋyaŋke šni kte",
      "akhé wačhíŋ šni",
      "líla wačhíŋ šni",
      "akhé wačhíŋ šni",
      "tókša  akhé waŋčhíŋyaŋke šni kte",
      "líla wašté, eyáš tókša akhé waŋčhíŋyaŋke šni kte",
      "wíŋyaŋ akhé wóglaka wačhíŋ šni",
      "akhé  wačhíŋ šni",
      "líla wašté, eyáš tókša akhé waŋčhíŋyaŋke šni kte",
      "čhaŋté šiča, tókša akhé waŋčhíŋyaŋke šni kte",
      "wíŋyaŋ tókša akhé waŋčhíŋyaŋke šni kte",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana tókša akhé waŋčhíŋyaŋke šni kte", ["Ana"]), "ana tókša akhé waŋčhíŋyaŋke šni kte").toBe(true);
    expect(againDeclineForCounterpart("ana tókša akhé waŋčhíŋyaŋke šni kte", ["Marko"]), "ana tókša akhé waŋčhíŋyaŋke šni kte").toBe(false);
    expect(againDeclineForCounterpart("marko tókša akhé waŋčhíŋyaŋke šni kte", ["Marko"]), "marko tókša akhé waŋčhíŋyaŋke šni kte").toBe(true);
    expect(againDeclineForCounterpart("ana akhé wóglaka wačhíŋ šni", ["Ana"]), "ana akhé wóglaka wačhíŋ šni").toBe(true);
    expect(againDeclineForCounterpart("ana marie tókša akhé waŋčhíŋyaŋke šni kte", ["Ana Marie"]), "ana marie tókša akhé waŋčhíŋyaŋke šni kte").toBe(true);
    expect(againDeclineForCounterpart("ana marie akhé wóglaka wačhíŋ šni", ["Ana Marie"]), "ana marie akhé wóglaka wačhíŋ šni").toBe(true);
    expect(againDeclineForCounterpart("ana marie akhé wóglaka wačhíŋ šni", ["Ana"]), "ana marie akhé wóglaka wačhíŋ šni").toBe(false);
    expect(againDeclineForCounterpart("marko akhé wóglaka wačhíŋ šni", ["Marko"]), "marko akhé wóglaka wačhíŋ šni").toBe(true);
    expect(againDeclineForCounterpart("ana akhé wóglaka wačhíŋ šni", ["Marko"]), "ana akhé wóglaka wačhíŋ šni").toBe(false);
    expect(againDeclineForCounterpart("josé tókša akhé waŋčhíŋyaŋke šni kte", ["José"]), "josé tókša akhé waŋčhíŋyaŋke šni kte").toBe(true);
    expect(againDeclineForCounterpart("josé tókša akhé waŋčhíŋyaŋke šni kte", ["Jos"]), "josé tókša akhé waŋčhíŋyaŋke šni kte").toBe(false);
    expect(againDeclineForCounterpart("josé tókša akhé waŋčhíŋyaŋke šni kte", ["José"]), "josé tókša akhé waŋčhíŋyaŋke šni kte").toBe(true);
    expect(againDeclineForCounterpart("robin tókša akhé waŋčhíŋyaŋke šni kte", ["Robin"]), "robin tókša akhé waŋčhíŋyaŋke šni kte").toBe(true);
    expect(againDeclineForCounterpart("robin tókša akhé waŋčhíŋyaŋke šni kte", ["Rob"]), "robin tókša akhé waŋčhíŋyaŋke šni kte").toBe(false);
    expect(againDeclineForCounterpart("jon tókša akhé waŋčhíŋyaŋke šni kte", ["Jo"]), "jon tókša akhé waŋčhíŋyaŋke šni kte").toBe(false);
    expect(againDeclineForCounterpart("ana tókša akhé waŋčhíŋyaŋkiŋ kte", ["Ana"]), "ana tókša akhé waŋčhíŋyaŋkiŋ kte").toBe(false);
    expect(againDeclineForCounterpart("lakȟótiyapi tókša akhé waŋčhíŋyaŋke šni kte", ["Ana"]), "lakȟótiyapi tókša akhé waŋčhíŋyaŋke šni kte").toBe(false);
    expect(againDeclineForCounterpart("iná tókša akhé waŋčhíŋyaŋke šni kte", ["Ana"]), "iná tókša akhé waŋčhíŋyaŋke šni kte").toBe(false);
    expect(againDeclineForCounterpart("tókša akhé waŋčhíŋyaŋke šni kte", ["Ana"]), "tókša akhé waŋčhíŋyaŋke šni kte").toBe(true);
    expect(againDeclineForCounterpart("marko tókša akhé waŋčhíŋyaŋke šni kte", ["Ana"]), "marko tókša akhé waŋčhíŋyaŋke šni kte").toBe(false);
    expect(againDeclineForCounterpart("owákaȟniǧe šni, ana tókša akhé waŋčhíŋyaŋkiŋ kte", ["Ana"]), "owákaȟniǧe šni, ana tókša akhé waŋčhíŋyaŋkiŋ kte").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta tókša akhé waŋčhíŋyaŋke šni kte", ["Alpha-Beta"]), "alpha-beta tókša akhé waŋčhíŋyaŋke šni kte").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta tókša akhé waŋčhíŋyaŋke šni kte", ["Beta"]), "alpha-beta tókša akhé waŋčhíŋyaŋke šni kte").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta tókša akhé waŋčhíŋyaŋke šni kte", ["Alpha"]), "alpha-beta tókša akhé waŋčhíŋyaŋke šni kte").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta akhé wóglaka wačhíŋ šni", ["Alpha-Beta"]), "alpha-beta akhé wóglaka wačhíŋ šni").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta akhé wóglaka wačhíŋ šni", ["Beta"]), "alpha-beta akhé wóglaka wačhíŋ šni").toBe(false);
    expect(againDeclineForCounterpart("ana  tókša akhé waŋčhíŋyaŋke šni kte", ["Ana"]), "ana  tókša akhé waŋčhíŋyaŋke šni kte").toBe(true);
    expect(againDeclineForCounterpart("iná akhé wóglaka wačhíŋ šni", ["Ana"]), "iná akhé wóglaka wačhíŋ šni").toBe(false);
    expect(againDeclineForCounterpart("ana tókša akhé waŋčhíŋyaŋke šni kte", ["Ana", "Marko"]), "ana tókša akhé waŋčhíŋyaŋke šni kte").toBe(true);
    expect(againDeclineForCounterpart("ana marie tókša akhé waŋčhíŋyaŋke šni kte", ["Ana"]), "ana marie tókša akhé waŋčhíŋyaŋke šni kte").toBe(false);
    expect(againDeclineForCounterpart("até tókša akhé waŋčhíŋyaŋke šni kte", ["Marko"]), "até tókša akhé waŋčhíŋyaŋke šni kte").toBe(false);
    expect(againDeclineForCounterpart("josé akhé wóglaka wačhíŋ šni", ["José"]), "josé akhé wóglaka wačhíŋ šni").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["tókša akhé", "neutral", false],
      ["tókša akhé", "neutral", false],
      ["líla philámayaye, tókša akhé", "neutral", false],
      ["tókša akhé, líla wašté", "positive", false],
      ["owákaȟniǧe šni, tókša akhé waŋčhíŋyaŋkiŋ kte", "neutral", false],
      ["owákaȟniǧe šni ana tókša akhé waŋčhíŋyaŋkiŋ kte", "neutral", false],
      ["owákaȟniǧe šni, ana tókša akhé waŋčhíŋyaŋkiŋ kte", "neutral", false],
      ["tókša akhé waŋčhíŋyaŋkiŋ kte, eyáš owákaȟniǧe šni", "neutral", false],
      ["owákaȟniǧe šni, eyáš tókša akhé waŋčhíŋyaŋkiŋ kte", "neutral", true],
      ["owákaȟniǧe šni, eyáš ana tókša akhé waŋčhíŋyaŋkiŋ kte", "neutral", true],
      ["lakȟótiyapi wašté", "neutral", false],
      ["lakȟótiyapi líla wašté", "neutral", false],
      ["lakȟótiyapi wašté šni", "neutral", false],
      ["lakȟótiyapi líla wašté", "neutral", false],
      ["aǧúyapi wašté", "neutral", false],
      ["aǧúyapi wašté šni", "neutral", false],
      ["wí líla wašté", "neutral", false],
      ["wí wašté šni", "neutral", false],
      ["waȟčá wašté", "neutral", false],
      ["wí wašté šni", "neutral", false],
      ["thípi wašté", "neutral", false],
      ["wíŋyaŋ aǧúyapi thípi wašté", "neutral", false],
      ["wíŋyaŋ aǧúyapi thípi wašté šni", "neutral", false],
      ["waȟčá wašté šni", "neutral", false],
      ["aǧúyapi wašté", "neutral", false],
      ["lakȟótiyapi wašté", "neutral", false],
      ["waȟčá wašté", "neutral", false],
      ["aǧúyapi wašté šni", "neutral", false],
      ["waȟčá wašté šni", "neutral", false],
      ["wí wašté šni", "neutral", false],
      ["lakȟótiyapi tókša akhé waŋčhíŋyaŋkiŋ kte", "neutral", false],
      ["waȟčá akhé wóglaka wačhíŋ", "neutral", false],
      ["iná tókša akhé waŋčhíŋyaŋkiŋ kte", "neutral", false],
      ["até tókša akhé waŋčhíŋyaŋkiŋ kte", "neutral", false],
      ["iná tókša akhé waŋčhíŋyaŋke šni kte", "neutral", false],
      ["iná akhé wóglaka wačhíŋ šni", "neutral", false],
      ["šiča šni", "neutral", false],
      ["čík'ala šni", "neutral", false],
      ["híŋhaŋni wašté", "neutral", false],
      ["híŋhaŋni thípi", "neutral", false],
      ["hau", "neutral", false],
      ["wíyuškiŋyaŋ waŋčhíŋyaŋke", "neutral", false],
      ["tókša akhé", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
