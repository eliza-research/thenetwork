import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Maltese counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "kien mill-isbaħ", "il-laqgħa kienet mill-isbaħ",
      "il-konversazzjoni kienet mill-isbaħ", "kien fantastiku",
      "il-laqgħa kienet fantastika", "kien sabiħ ħafna",
      "il-ħarġa kienet sabiħa ħafna", "ħadt pjaċir ħafna",
      "ħadt gost ħafna", "kien divertenti ħafna",
      "qbilna ħafna", "kien hemm kimika tajba bejnietna",
      "faċli nitkellem miegħu", "faċli nitkellem magħha",
      "il-konversazzjoni kienet faċli", "marret tajjeb",
      "marret tajjeb ħafna", "huwa divertenti ħafna",
      "hija divertenti ħafna", "huwa bniedem mill-isbaħ",
      "hija bniedma mill-isbaħ", "għoġbitni l-konversazzjoni",
      "għoġbitni l-laqgħa",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ma għandna xejn komuni", "għandna ftit komuni",
      "mhux ħafna komuni", "ma kien hemm ebda kimika",
      "ma kien hemm ebda kimika bejnietna", "ma kienx hemm kimika",
      "mhux it-tip tiegħi", "mhuwiex it-tip tiegħi",
      "mhijiex it-tip tiegħi", "ma ħadtx pjaċir",
      "ma ħadtx gost", "ma għoġobnix",
      "kien goff", "kienet goffa",
      "ħassejtni skomdu", "ħassejtni skomda",
      "kien skomdu", "kien skomdu ħafna",
      "kien tedjanti", "il-konversazzjoni kienet tedjanti",
      "kien terribbli", "il-laqgħa kienet terribbli",
      "kien stramb", "l-atmosfera kienet stramba",
      "kien medjokri", "ma kienx mill-isbaħ",
      "ma marretx tajjeb", "ma qbilniex",
      "ma qbilniex sew",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "nixtieq niltaqa' miegħek mill-ġdid", "irrid niltaqa' miegħek mill-ġdid",
      "nixtieq narak mill-ġdid", "irrid narak mill-ġdid",
      "nixtieq niltaqgħu mill-ġdid", "irrid niltaqgħu mill-ġdid",
      "niltaqgħu mill-ġdid", "nittama li niltaqgħu mill-ġdid",
      "nixtieq nitkellem miegħek mill-ġdid", "nixtieq niltaqa' ma' ana mill-ġdid",
      "irrid niltaqa' ma' marko mill-ġdid", "nixtieq niltaqa' ma' ana maria mill-ġdid",
      "nixtieq nara lil ana mill-ġdid", "nixtieq niltaqa' ma' alpha-beta mill-ġdid",
      "kien mill-isbaħ, nixtieq niltaqa' miegħek mill-ġdid",
      "niltaqgħu mill-ġdid dalwaqt", "nittama li niltaqgħu mill-ġdid dalwaqt",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ma rridx niltaqa' miegħek mill-ġdid", "ma rridx narak mill-ġdid",
      "ma rridx niltaqgħu mill-ġdid", "ma nixtieqx niltaqa' miegħek mill-ġdid",
      "ma nixtieqx narak mill-ġdid", "ma nixtieqx niltaqgħu mill-ġdid",
      "m'għandix interess niltaqa' miegħek mill-ġdid", "m'għandix interess niltaqgħu mill-ġdid",
      "nippreferi ma niltaqax miegħek mill-ġdid", "nippreferi ma narakx mill-ġdid",
      "darba waħda biżżejjed", "m'hemmx għalfejn niltaqgħu mill-ġdid",
      "ma  rridx niltaqgħu mill-ġdid", "marret tajjeb imma ma rridx niltaqgħu mill-ġdid",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ma rridx niltaqa' ma' ana mill-ġdid", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ma rridx niltaqa' ma' ana mill-ġdid", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ma rridx niltaqa' ma' marko mill-ġdid", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ma nixtieqx niltaqa' ma' ana mill-ġdid", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ma rridx nara lil ana mill-ġdid", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nippreferi ma niltaqax ma' ana mill-ġdid", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("m'għandix interess niltaqa' ma' ana mill-ġdid", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("m'għandix interess li nara lil ana mill-ġdid", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ma nixtieqx nara lil ana mill-ġdid", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ma rridx niltaqa' ma' ana maria mill-ġdid", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ma rridx niltaqa' ma' ana maria mill-ġdid", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ma rridx niltaqa' ma' josé mill-ġdid", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ma rridx niltaqa' ma' josé mill-ġdid", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("ma rridx niltaqa' ma' jose\u0301 mill-ġdid", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ma rridx niltaqa' ma' robin mill-ġdid", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("ma rridx niltaqa' ma' robin mill-ġdid", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("ma rridx niltaqa' ma' jon mill-ġdid", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("nixtieq niltaqa' ma' ana mill-ġdid", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("nixtieq nara l-film mill-ġdid", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ma rridx niltaqa' ma' ħija mill-ġdid", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ma rridx niltaqa' miegħek mill-ġdid", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ma rridx niltaqa' ma' marko mill-ġdid", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("mhux ċert, nixtieq niltaqa' ma' ana mill-ġdid", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ma rridx niltaqa' ma' alpha-beta mill-ġdid", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ma rridx niltaqa' ma' alpha-beta mill-ġdid", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ma rridx niltaqa' ma' alpha-beta mill-ġdid", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("ma nixtieqx nara lil alpha-beta mill-ġdid", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ma nixtieqx nara lil alpha-beta mill-ġdid", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ma  rridx niltaqa' ma' ana mill-ġdid", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ma rridx niltaqa' ma' oħti mill-ġdid", ["Ana"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["grazzi", "neutral", false],
      ["grazzi ħafna", "neutral", false],
      ["grazzi mill-ġdid", "neutral", false],
      ["grazzi ħafna mill-ġdid", "neutral", false],
      ["mhux ċert, nixtieq niltaqa' miegħek mill-ġdid", "neutral", false],
      ["forsi niltaqgħu mill-ġdid", "neutral", false],
      ["mhux ċert, nixtieq niltaqa' ma' ana mill-ġdid", "neutral", false],
      ["nixtieq niltaqa' miegħek mill-ġdid, imma mhux ċert", "neutral", false],
      ["mhux ċert, imma nixtieq niltaqa' miegħek mill-ġdid", "neutral", true],
      ["mhux ċert, imma nixtieq niltaqa' ma' ana mill-ġdid", "neutral", true],
      ["il-film kien mill-isbaħ", "neutral", false],
      ["il-film kien tedjanti", "neutral", false],
      ["il-kafè kien tajjeb", "neutral", false],
      ["il-kafè kien ħażin", "neutral", false],
      ["l-ikel kien tajjeb", "neutral", false],
      ["l-ikel kien ħażin", "neutral", false],
      ["il-mużika kienet mill-isbaħ", "neutral", false],
      ["it-temp kien terribbli", "neutral", false],
      ["il-post kien mill-isbaħ", "neutral", false],
      ["il-persunal kien gentili", "neutral", false],
      ["il-persunal kien goff", "neutral", false],
      ["is-siġġu kien skomdu", "neutral", false],
      ["għoġobni l-kafè", "neutral", false],
      ["ma għoġobnix il-kafè", "neutral", false],
      ["għoġobni il-film", "neutral", false],
      ["għoġbitni il-mużika", "neutral", false],
      ["nixtieq nara l-film mill-ġdid", "neutral", false],
      ["nixtieq nisma' l-mużika mill-ġdid", "neutral", false],
      ["nixtieq niltaqa' ma' ħija mill-ġdid", "neutral", false],
      ["nixtieq niltaqa' ma' oħti mill-ġdid", "neutral", false],
      ["ma rridx niltaqa' ma' ħija mill-ġdid", "neutral", false],
      ["ma rridx niltaqa' ma' oħti mill-ġdid", "neutral", false],
      ["ma kienx tedjanti", "neutral", false],
      ["ma kienx skomdu", "neutral", false],
      ["ma kienx goff", "neutral", false],
      ["ma kienx stramb", "neutral", false],
      ["ma kienx terribbli", "neutral", false],
      ["jien għajjien", "neutral", false],
      ["jien għajjiena", "neutral", false],
      ["jien bil-ġuħ", "neutral", false],
      ["naħdem għada", "neutral", false],
      ["niltaqgħu għada", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
