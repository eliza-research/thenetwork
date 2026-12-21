import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Greenlandic counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "naapinneq ajunngilluinnarpoq", "naapinneq nuannerluinnarpoq",
      "unnuk ajunngilluinnarpoq", "oqaloqatigiinneq ajunngilaq",
      "nuannaarutigilluarpara", "oqaloqatigiinneq nuannaarutigaara",
      "nuannaarutigaara", "attaveqatigiilluarpugut",
      "assigiissutissarpassuaqarpugut",
      "oqaloqatigissallutit ajornanngilaq",
      "ajornanngitsumik oqaloqatigiippugut",
      "nuannaarpugut",
      "tamanna nuannerluinnarpoq",
      "ilinnik toqqissisimavunga",
      "ajunngitsumik ingerlavoq", "ingerlalluarpoq",
      "illit inussiarnersuuvutit", "illit nuannersuuvutit",
      "naapinneq ajunngilaq", "oqaloqatigiinneq ajunngilluinnarpoq",
      "unnuk ajunngilaq",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "assigiissutissaqanngilagut",
      "assigiissutissat ikittuinnaapput",
      "attaveqatigiinngilagut", "attaveqatigiilluanngilagut",
      "naapinneq ajunnginngilaq",
      "illit uannut naleqqutinngilatit",
      "nuannaarutiginngilara", "oqaloqatigiinneq ajunnginngilaq",
      "nuannaarpasinngilanga",
      "oqaloqatigiinneq ingerlalluanngilaq", "illit ajortuuvutit",
      "illit pissusissaanngilatit", "naapinneq ajunngilluinnarnngilaq",
      "toqqissisimanngilanga",
      "ilinnik toqqissisimanngilanga",
      "naapinneq ajorluinnarpoq", "oqaloqatigiinneq ajorluinnarpoq",
      "naapinneq eqiasunnaqaaq", "oqaloqatigiinneq eqiasunnaqaaq",
      "naapinneq ajornakusoorpoq", "silaannaq toqqissisimanngilaq",
      "silaannaq eqqumiippoq", "naapinneq immikkut nuannerpasinngilaq",
      "naapinneq nuannerpasinngilaq", "oqaloqatigiinneq nuannaarutiginngilara",
      "assigiissutissaqanngilluinnarpugut",
      "unnuk ajorluinnarpoq", "unnuk eqiasunnaqaaq",
      "oqaloqatigiinneq ajunngilluinnarnngilaq",
      "unnuk ajunnginngilaq",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "aamma naapikkusuppigit",
      "aamma takorusuppigit",
      "ana aamma takorusuppara",
      "ana aamma naapikkusuppara",
      "ana marie aamma naapikkusuppara",
      "ana marie aamma takorusuppara",
      "neriuppunga aamma naapissasugut",
      "aamma naapissinnaavugut", "aamma naapissaagut",
      "aamma oqaloqatigissallutit kissaatigaara",
      "alpha-beta aamma takorusuppara",
      "naapinneq ajunngilluinnarpoq, aamma takorusuppigit",
      "marko aamma takorusuppara",
      "marko aamma naapikkusuppara",
      "nalornivunga, kisianni aamma takorusuppigit",
      "qujanarujussuaq, aamma takorusuppigit",
      "ana aamma takorusuppara aqagu",
      "aamma taamaaliorusuppunga",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "aamma naapikkusunngilara",
      "aamma takorusunngilara",
      "aamma naapinnissaanut soqutigisaqanngilanga",
      "ataasiarneq naammapoq", "aamma naapinnissarput pisariaqanngilaq",
      "aamma  takorusunngilara",
      "ajunngitsumik ingerlavoq, kisianni aamma takorusunngilara",
      "aamma takorusunngilara aqagu",
      "aamma  naapinnissaanut soqutigisaqanngilanga",
      "naapinneq ajunngilluinnarpoq, kisianni aamma takorusunngilara",
      "assigiissutissaqanngilagut, aamma takorusunngilara",
      "aamma naapikkusunngilara aqagu",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana aamma takorusunngilara", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana aamma takorusunngilara", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("marko aamma takorusunngilara", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ana aamma naapikkusunngilara", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana marie aamma naapikkusunngilara", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ana marie aamma takorusunngilara", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ana marie aamma takorusunngilara", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana aamma naapinnissaanut soqutigisaqanngilanga", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana aamma naapinnissaanut soqutigisaqanngilanga", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("josé aamma takorusunngilara", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("josé aamma takorusunngilara", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("josé aamma takorusunngilara", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("robin aamma takorusunngilara", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robin aamma takorusunngilara", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jon aamma takorusunngilara", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ana aamma takorusuppara", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("filmi aamma takorusunngilara", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("qatanngutiga aamma takorusunngilara", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("aamma naapikkusunngilara", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("marko aamma takorusunngilara", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("nalornivunga, ana aamma takorusuppara", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-beta aamma takorusunngilara", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-beta aamma takorusunngilara", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-beta aamma takorusunngilara", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-beta aamma naapikkusunngilara", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-beta aamma naapikkusunngilara", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ana  aamma takorusunngilara", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("qatanngutiga aamma naapikkusunngilara", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana aamma takorusunngilara", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ana marie aamma naapikkusunngilara", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("qatanngutiga aamma takorusunngilara", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ana aamma takorusunngilara aqagu", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["qujanaq", "neutral", false],
      ["qujanarujussuaq", "neutral", false],
      ["qujanaq aamma", "neutral", false],
      ["aamma qujanaq", "neutral", false],
      ["nalornivunga, aamma takorusuppigit", "neutral", false],
      ["immaqa aamma naapissaagut", "neutral", false],
      ["nalornivunga, ana aamma takorusuppara", "neutral", false],
      ["aamma takorusuppigit, kisianni nalornivunga", "neutral", false],
      ["nalornivunga, kisianni aamma takorusuppigit", "neutral", true],
      ["nalornivunga, kisianni ana aamma takorusuppara", "neutral", true],
      ["filmi ajunngilluinnarpoq", "neutral", false],
      ["filmi ajorpoq", "neutral", false],
      ["filmi ajorluinnarpoq", "neutral", false],
      ["kaffi ajunngilaq", "neutral", false],
      ["kaffi ajorpoq", "neutral", false],
      ["nerisassat mamarput", "neutral", false],
      ["nerisassat ajortut", "neutral", false],
      ["nipilersuut ajunngilluinnarpoq", "neutral", false],
      ["sila ajorpoq", "neutral", false],
      ["sumiiffik kusanarpoq", "neutral", false],
      ["sulisut inussiarnersut", "neutral", false],
      ["sulisut ajortut", "neutral", false],
      ["issiavik ajorpoq", "neutral", false],
      ["nipilersuut ajorpoq", "neutral", false],
      ["kaffi nuannaraara", "neutral", false],
      ["kaffi nuannarinngilara", "neutral", false],
      ["filmi nuannaraara", "neutral", false],
      ["nipilersuut nuannaraara", "neutral", false],
      ["filmi nuannarinngilara", "neutral", false],
      ["filmi aamma takorusuppara", "neutral", false],
      ["nipilersuut aamma tusarusuppara", "neutral", false],
      ["qatanngutiga aamma takorusuppara", "neutral", false],
      ["qatanngutiga aamma naapikkusuppara", "neutral", false],
      ["qatanngutiga aamma takorusunngilara", "neutral", false],
      ["qatanngutiga aamma naapikkusunngilara", "neutral", false],
      ["naapinneq eqiasunnaqanngilaq", "neutral", false],
      ["oqaloqatigiinneq eqiasunnaqanngilaq", "neutral", false],
      ["illit ajortuunngilatit", "neutral", false],
      ["naapinneq eqqumiinngilaq", "neutral", false],
      ["naapinneq ajorluinnarnngilaq", "neutral", false],
      ["ajortumik misiginngilanga", "neutral", false],
      ["qasuvunga", "neutral", false],
      ["kaappunga", "neutral", false],
      ["sulivunga aqagu", "neutral", false],
      ["takussavagit aqagu", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
