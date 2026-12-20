import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Macedonian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "mnogu mi se dopadna", "mi se dopadna",
      "sredbata bese sjajna", "razgovorot bese interesen",
      "bese mnogu prijatno", "mnogu e ljubezen",
      "meǵu nas imaše hemija", "lesno se razgovaraše so nea",
      "mnogu se smeevme", "ubavo si pominavme",
      "imame mnogu zaedničko", "e mnogu ljubezna",
      "e mnogu interesna", "drago mi e što te zapoznav",
      "sè pomina odlično", "ni bese ubavo",
      "bese zabavno", "večerta bese prekrasna",
      "e mnogu simpatična", "bea mnogu ljubezni",
      "razgovorite bea interesni", "sredbata bese prijatna",
      "baš uživav", "dopadna mi se",
      "многу ми се допадна",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nemase hemija", "nikakva hemija",
      "nemame ništo zaedničko", "nemame mnogu zaedničko",
      "ne e moj tip", "ne e za mene",
      "ne mi se dopadna", "ne uživav",
      "sredbata bese dosadna", "razgovorot bese dosaden",
      "mnogu e dosaden", "mi bese neprijatno",
      "bese neprijatno", "bese neljubezen",
      "bese neljubezna", "bese laden",
      "sredbata bese užasna", "bese užasno",
      "mnogu e čuden", "čudna atmosfera",
      "ne bese ništo posebno", "pomina mnogu lošo",
      "ne bese zabavno", "neprijatno iskustvo",
      "bese dosadno", "ne se vklopivme",
      "e mnogu čudna", "ne bese prijatno",
      "немаше хемија", "sredbata bese neprijatna",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "bi sakal da se vidime povtorno", "bi sakala da se vidime povtorno",
      "bi sakal povtorno da go vidam", "ajde da se vidime povtorno",
      "се надевам дека ќе се видиме повторно",
      "sakam da se vidime povtorno",
      "bi sakal da se vidam povtorno so Ana",
      "bi sakala da se vidam povtorno so Marko",
      "bi sakal da povtorime",
      "sakam da povtorime",
      "sredbata bese sjajna, bi sakal da se vidime povtorno",
      "bi sakal da se vidime ušte ednaš",
      "би сакал да се видиме повторно",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ne sakam da se vidime povtorno", "ne sakam poveke da go vidam",
      "ne sakam poveke da ja vidam",
      "ne sakam nova sredba",
      "ednaš e dovolno", "nema smisla da se vidime povtorno",
      "ne sakam poveke da se vidime",
      "ne sakam  da  se  vidime  povtorno",
      "ne bi sakal da se vidime povtorno",
      "ne bi sakala da se vidime povtorno",
      "poveke ne sakam da se vidime",
      "не сакам да се видиме повторно",
      "Ne sakam da povtorime.",
      "ne sakam da go povtorime toa",
      "НЕ САКАМ ДА ПОВТОРИМЕ.",
      "Ne sakam da  povtorime.",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ne sakam da se vidam povtorno so Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne sakam da se vidam povtorno so Ana", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ne sakam da se vidam povtorno so Marko", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("so Ana ne sakam povtorno da se vidam", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne sakam da se vidam so Ana povtorno", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne sakam da se vidam povtorno so Milica", ["Milica"])).toBe(true);
    expect(againDeclineForCounterpart("ne sakam povtorno da ja vidam Milica", ["Milica"])).toBe(true);
    expect(againDeclineForCounterpart("ne sakam povtorno da ja vidam Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne sakam Ana povtorno da ja vidam", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne sakam povtorno da ja vidam Ana", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ne bi sakal da se vidam povtorno so Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne sakam povtorno da go vidam Marko", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ne sakam da se vidam povtorno so Petar", ["Petar"])).toBe(true);
    expect(againDeclineForCounterpart("не сакам да се видам повторно со Ана", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("bi sakal da se vidam povtorno so Ana", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne sakam ušte ednaš da go gledam filmot", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ne sakam da se vidam poveke so Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ne sakam da se vidam povtorno so Miloš", ["Miloš"])).toBe(true);
    expect(againDeclineForCounterpart("ne sakam da se vidam povtorno so Miloš", ["Милош"])).toBe(true);
    expect(againDeclineForCounterpart("ne sakam da se vidam povtorno so Miloš", ["Ivan"])).toBe(false);
    expect(againDeclineForCounterpart("ne sakam da se vidam povtorno so Ѓорѓе", ["Ѓорѓе"])).toBe(true);
    expect(againDeclineForCounterpart("ne sakam da se vidam povtorno so Ѓорѓе", ["Gjorgje"])).toBe(true);
    expect(againDeclineForCounterpart("ne sakam da se vidam povtorno so brat", ["Ana"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["blagodaram ušte ednaš", "neutral", false],
      ["ušte ednaš blagodaram", "neutral", false],
      ["mnogu blagodaram", "neutral", false],
      ["blagodaram", "neutral", false],
      ["ne sum siguren dali sakam da se vidime povtorno", "neutral", false],
      ["ne znam dali sakam da se vidime povtorno", "neutral", false],
      ["ne sum sigurna dali sakam da se vidime povtorno", "neutral", false],
      ["možebi bi sakal da se vidime povtorno", "neutral", false],
      ["možebi ke se vidime povtorno", "neutral", false],
      ["ne znam dali sakam da povtorime", "neutral", false],
      ["Mnogu mi se dopadna hranata.", "neutral", false],
      ["Mnogu mi se dopadna kafeto.", "neutral", false],
      ["filmot mi se dopadna", "neutral", false],
      ["ne bese dosadno", "neutral", false],
      ["razgovorot ne bese dosaden", "neutral", false],
      ["ne bese neljubezen", "neutral", false],
      ["ne mi bese neprijatno", "neutral", false],
      ["ne bese neprijatno", "neutral", false],
      ["filmot bese dosaden", "neutral", false],
      ["hranata bese odlična", "neutral", false],
      ["vremeto bese ubavo", "neutral", false],
      ["kelnerot bese neljubezen", "neutral", false],
      ["bi sakal ušte ednaš da go gledam filmot", "neutral", false],
      ["ne sakam ušte ednaš da go gledam filmot", "neutral", false],
      ["umoren sum", "neutral", false],
      ["ušte edno kafe, ve molam", "neutral", false],
      ["доаѓа утре", "neutral", false],
      ["ne znam", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["večerata bese super", "neutral", false],
      ["sredbata e utre vo sedum", "neutral", false],
      ["filmot bese interesen", "neutral", false],
      ["stolot bese neprijaten", "neutral", false],
      ["it was great, blagodaram", "positive", false],
      ["kafeto ne mi se dopadna", "neutral", false],
      ["ne e čuden", "neutral", false],
      ["muzikata mi se dopadna", "neutral", false],
      ["ne mi se dopadna kafeto", "neutral", false],
      ["Ne mi se dopadna ova kafe.", "neutral", false],
      ["Mnogu mi se dopadna ova kafe.", "neutral", false],
      ["ova kafe mi se dopadna", "neutral", false],
      ["ova kafe ne mi se dopadna", "neutral", false],
      ["mi se dopadna taa muzika", "neutral", false],
      ["ne mi se dopadna ovoj film", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
