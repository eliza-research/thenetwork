import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Mapudungun counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "rume küme", "küme",
      "küme trawün",
      "rume ayüwün",
      "küme tripay",
      "küme pewiyu",
      "küme nütramkawiyu",
      "rume küme nütramkawiyu",
      "ayekaiyu",
      "rume ayekaiyu",
      "fey küme", "fey rume küme",
      "rume küme trawün",
      "rume küme, rume ayüwün",
      "küme pewiyu, küme nütramkawiyu",
      "rume ayüwün, ayekaiyu",
      "fey küme, küme pewiyu",
      "küme, küme tripay",
      "küme trawün, rume ayekaiyu",
      "küme nütramkawiyu, rume ayüwün",
      "fey rume küme, ayekaiyu",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "chem kimuwlayiyu",
      "pichi kimuwlayiyu",
      "kimuwlayiyu",
      "küme tripalay",
      "fey ayüwlay",
      "ayüwlay",
      "fey weda",
      "fey rume weda", "küme duamlan",
      "rume ayüwlay",
      "yewenün",
      "rume üngkü", "re femngechi",
      "weda trawün",
      "küme nütramkalayiyu",
      "küme tripalay, yewenün",
      "kimuwlayiyu, chem kimuwlayiyu",
      "rume üngkü, yewenün",
      "fey weda, ayüwlay",
      "re femngechi, pichi kimuwlayiyu",
      "küme duamlan, kimuwlayiyu",
      "weda trawün, rume ayüwlay",
      "küme tripalay, ayüwlay",
      "yewenün, chem kimuwlayiyu",
      "fey rume weda, ayüwlay",
      "küme duamlan, fey ayüwlay",
      "re femngechi, chem kimuwlayiyu",
      "weda trawün, ayüwlay",
      "rume ayüwlay, fey ayüwlay",
      "rume üngkü, kimuwlayiyu",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "ayüwün wüño pewayu",
      "ayüwün wüño pean",
      "ayüwün wüño pean ana",
      "ayüwün wüño pean ana marie",
      "ayüwün wüño ana engu nütramkayan",
      "ayüwün wüño ana marie engu nütramkayan",
      "ayüwün wüño nütramkayan",
      "ayüwün wüño pean alpha-beta",
      "rume küme, ayüwün wüño pean",
      "ayüwün wüño pean marko",
      "ayüwün wüño marko engu nütramkayan",
      "kimlan, welu ayüwün wüño pewayu",
      "chaltu may, ayüwün wüño pewayu",
      "ayüwün wüño pean ana wüle",
      "ka trawün ayüwün",
      "küme tripay, ayüwün wüño pewayu",
      "küme pewiyu, ayüwün wüño pean",
      "ayüwün wüño pean josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ayülan wüño pewayu",
      "ayülan wüño pean",
      "ayülan wüño nütramkayan",
      "turpu ka", "ka trawün ayülan",
      "ayülan  wüño pewayu",
      "rume küme, welu ayülan wüño pean",
      "ayülan wüño pean wüle",
      "ayülan  wüño nütramkayan",
      "rume küme, welu ayülan wüño pewayu",
      "chem kimuwlayiyu, ayülan wüño pean",
      "ayülan wüño pewayu wüle",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ayülan wüño pean ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ayülan wüño pean ana", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ayülan wüño pean marko", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ayülan wüño ana engu nütramkayan", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ayülan wüño pean ana marie", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ayülan wüño ana marie engu nütramkayan", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ayülan wüño ana marie engu nütramkayan", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ayülan wüño marko engu nütramkayan", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ayülan wüño ana engu nütramkayan", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ayülan wüño pean josé", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ayülan wüño pean josé", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("ayülan wüño pean jose\u0301", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ayülan wüño pean robin", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("ayülan wüño pean robin", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("ayülan wüño pean jon", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ayüwün wüño pean ana", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ayülan wüño pean cine", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ayülan wüño pean peñi", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ayülan wüño pewayu", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ayülan wüño pean marko", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("kimlan, ayüwün wüño pean ana", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ayülan wüño pean alpha-beta", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ayülan wüño pean alpha-beta", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ayülan wüño pean alpha-beta", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("ayülan wüño alpha-beta engu nütramkayan", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ayülan wüño alpha-beta engu nütramkayan", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ayülan  wüño pean ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ayülan wüño peñi engu nütramkayan", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ayülan wüño pean ana", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ayülan wüño pean ana marie", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ayülan wüño pean lamngen", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ayülan wüño pean ana wüle", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["chaltu may", "neutral", false],
      ["chaltu may ka", "neutral", false],
      ["ka chaltu may", "neutral", false],
      ["chaltu may, rume küme", "positive", false],
      ["kimlan, ayüwün wüño pewayu", "neutral", false],
      ["feychi ayüwün wüño pean", "neutral", false],
      ["kimlan, ayüwün wüño pean ana", "neutral", false],
      ["ayüwün wüño pewayu, welu kimlan", "neutral", false],
      ["kimlan, welu ayüwün wüño pewayu", "neutral", true],
      ["kimlan, welu ayüwün wüño pean ana", "neutral", true],
      ["cine küme", "neutral", false],
      ["cine weda", "neutral", false],
      ["cine rume küme", "neutral", false],
      ["kafe küme", "neutral", false],
      ["kafe weda", "neutral", false],
      ["iyael rume küme", "neutral", false],
      ["iyael weda", "neutral", false],
      ["ülkatun küme", "neutral", false],
      ["mawün weda", "neutral", false],
      ["ruka küme", "neutral", false],
      ["kellufe küme", "neutral", false],
      ["kellufe weda", "neutral", false],
      ["ülkatun weda", "neutral", false],
      ["ayüwün kafe", "neutral", false],
      ["ayüwün cine", "neutral", false],
      ["ayüwün ülkatun", "neutral", false],
      ["ayüwlay kafe", "neutral", false],
      ["ayüwlay ülkatun", "neutral", false],
      ["ayüwlay iyael", "neutral", false],
      ["ayüwün wüño pean cine", "neutral", false],
      ["ayüwün wüño ülkatun engu nütramkayan", "neutral", false],
      ["ayüwün wüño pean peñi", "neutral", false],
      ["ayüwün wüño pean lamngen", "neutral", false],
      ["ayülan wüño pean peñi", "neutral", false],
      ["ayülan wüño peñi engu nütramkayan", "neutral", false],
      ["yewenlan", "neutral", false],
      ["fey wedalay", "neutral", false],
      ["kansan", "neutral", false],
      ["kutranün", "neutral", false],
      ["wüle küdawayan", "neutral", false],
      ["wüle amuan", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
