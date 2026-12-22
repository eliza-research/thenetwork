import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Inuktitut counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "katimaniq piujummarik", "katimaniq quvianammarik",
      "unnuaq piujummarik", "uqaqatigiinniq piujuq",
      "quviasummarikpunga", "uqaqatigiinniq quviasuutiqpara",
      "quviasuutiqpara", "ilannariikpugut",
      "ajjigiiktugut",
      "uqaqatigijaksat ajurnanngittuq",
      "ajurnanngittumik uqaqatigiikpugut",
      "quviasukpugut",
      "tamanna quvianammarik",
      "ilingnik ippigusungittunga",
      "piujumik ingerlavuq", "piujummarik ingerlavuq",
      "ivvit inussiarnittutit", "ivvit quvianartutit",
      "katimaniq piujuq", "uqaqatigiinniq piujummarik",
      "unnuaq piujuq",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ajjigiinngittugut",
      "ajjigiiktut ikittuinnaat",
      "ilannariinngittugut", "attaveqatigiinngittugut",
      "katimaniq piunngittuq",
      "ivvit uvannut naammangittutit",
      "quviasuutiqinngilara", "uqaqatigiinniq piunngittuq",
      "quviasunngilanga",
      "uqaqatigiinniq piujumik ingerlanngittuq", "ivvit piunngittutit",
      "ivvit inussiarninngittutit", "katimaniq piujummarinngittuq",
      "ippigusukpunga",
      "ilingnik ippigusukpunga",
      "katimaniq piunngimmarik", "uqaqatigiinniq piunngimmarik",
      "katimaniq sinnaktuqsaq", "uqaqatigiinniq sinnaktuqsaq",
      "katimaniq ajurnartuq", "silaannaq ippigusunartuq",
      "silaannaq ajjigiinngittuq", "katimaniq immikkut quvianangittuq",
      "katimaniq quvianangittuq", "uqaqatigiinniq quviasuutiqinngilara",
      "uqaqatigiinniq ajurnartuq",
      "unnuaq piunngimmarik", "unnuaq sinnaktuqsaq",
      "uqaqatigiinniq piujummarinngittuq",
      "unnuaq piunngittuq",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "amma katimaqatigiigumavagit",
      "amma takujumavagit",
      "ana amma takujumavara",
      "ana amma katimaqatigiigumavara",
      "ana marie amma katimaqatigiigumavara",
      "ana marie amma takujumavara",
      "niriukpunga amma katimaqatigiigumaarpugut",
      "amma katimaqatigiissinnaavugut", "amma katimaqatigiigumaarpugut",
      "amma uqaqatigigumavagit",
      "alpha-beta amma takujumavara",
      "katimaniq piujummarik, amma takujumavagit",
      "marko amma takujumavara",
      "marko amma katimaqatigiigumavara",
      "qaujimanngilanga, kisiani amma takujumavagit",
      "qujannamiimmarik, amma takujumavagit",
      "ana amma takujumavara qauppat",
      "amma taimaigumavunga",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "amma katimaqatigiigumanngilara",
      "amma takujumanngilara",
      "amma katimaqatigiinnissaanut soqutiginngilara",
      "ataasiaq naammaktuq", "amma katimaqatigiinnissarput pisariaqanngittuq",
      "amma  takujumanngilara",
      "piujumik ingerlavuq, kisiani amma takujumanngilara",
      "amma takujumanngilara qauppat",
      "amma  katimaqatigiinnissaanut soqutiginngilara",
      "katimaniq piujummarik, kisiani amma takujumanngilara",
      "ajjigiinngittugut, amma takujumanngilara",
      "amma katimaqatigiigumanngilara qauppat",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana amma takujumanngilara", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana amma takujumanngilara", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("marko amma takujumanngilara", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ana amma katimaqatigiigumanngilara", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana marie amma katimaqatigiigumanngilara", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ana marie amma takujumanngilara", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ana marie amma takujumanngilara", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana amma katimaqatigiinnissaanut soqutiginngilara", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana amma katimaqatigiinnissaanut soqutiginngilara", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("josé amma takujumanngilara", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("josé amma takujumanngilara", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("josé amma takujumanngilara", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("robin amma takujumanngilara", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robin amma takujumanngilara", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jon amma takujumanngilara", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ana amma takujumavara", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("tarrijagaq amma takujumanngilara", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("qatanngutiga amma takujumanngilara", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("amma katimaqatigiigumanngilara", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("marko amma takujumanngilara", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("qaujimanngilanga, ana amma takujumavara", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-beta amma takujumanngilara", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-beta amma takujumanngilara", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-beta amma takujumanngilara", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-beta amma katimaqatigiigumanngilara", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-beta amma katimaqatigiigumanngilara", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ana  amma takujumanngilara", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("qatanngutiga amma katimaqatigiigumanngilara", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana amma takujumanngilara", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ana marie amma katimaqatigiigumanngilara", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("qatanngutiga amma takujumanngilara", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ana amma takujumanngilara qauppat", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["qujannamiik", "neutral", false],
      ["qujannamiimmarik", "neutral", false],
      ["qujannamiik amma", "neutral", false],
      ["amma qujannamiik", "neutral", false],
      ["qaujimanngilanga, amma takujumavagit", "neutral", false],
      ["immaqa amma katimaqatigiigumaarpugut", "neutral", false],
      ["qaujimanngilanga, ana amma takujumavara", "neutral", false],
      ["amma takujumavagit, kisiani qaujimanngilanga", "neutral", false],
      ["qaujimanngilanga, kisiani amma takujumavagit", "neutral", true],
      ["qaujimanngilanga, kisiani ana amma takujumavara", "neutral", true],
      ["tarrijagaq piujummarik", "neutral", false],
      ["tarrijagaq piunngittuq", "neutral", false],
      ["tarrijagaq piunngimmarik", "neutral", false],
      ["kaapi piujuq", "neutral", false],
      ["kaapi piunngittuq", "neutral", false],
      ["nirijaksat mamartut", "neutral", false],
      ["nirijaksat piunngittut", "neutral", false],
      ["inngirusiq piujummarik", "neutral", false],
      ["sila piunngittuq", "neutral", false],
      ["ini takuminartuq", "neutral", false],
      ["iqqanaijaqtit inussiarnittut", "neutral", false],
      ["iqqanaijaqtit piunngittut", "neutral", false],
      ["iksivautaq piunngittuq", "neutral", false],
      ["inngirusiq piunngittuq", "neutral", false],
      ["kaapi piugivara", "neutral", false],
      ["kaapi piuginngilara", "neutral", false],
      ["tarrijagaq piugivara", "neutral", false],
      ["inngirusiq piugivara", "neutral", false],
      ["tarrijagaq piuginngilara", "neutral", false],
      ["tarrijagaq amma takujumavara", "neutral", false],
      ["inngirusiq amma tusaagumavara", "neutral", false],
      ["qatanngutiga amma takujumavara", "neutral", false],
      ["qatanngutiga amma katimaqatigiigumavara", "neutral", false],
      ["qatanngutiga amma takujumanngilara", "neutral", false],
      ["qatanngutiga amma katimaqatigiigumanngilara", "neutral", false],
      ["katimaniq sinnaktuqsanngittuq", "neutral", false],
      ["uqaqatigiinniq sinnaktuqsanngittuq", "neutral", false],
      ["ivvit piunngittuunngittutit", "neutral", false],
      ["katimaniq ajjigiinngittuunngittuq", "neutral", false],
      ["katimaniq piunngimmarinngittuq", "neutral", false],
      ["piunngittumik ippigusungilanga", "neutral", false],
      ["qasuvunga", "neutral", false],
      ["kaappunga", "neutral", false],
      ["iqqanaijaqpunga qauppat", "neutral", false],
      ["takujumaarpagit qauppat", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
