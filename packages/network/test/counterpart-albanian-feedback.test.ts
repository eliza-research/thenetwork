import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Albanian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "më pëlqeu shumë", "më pëlqeu",
      "takimi ishte i shkëlqyer", "biseda ishte interesante",
      "ishte shumë këndshëm", "është shumë i sjellshëm",
      "mes nesh kishte kimi", "ishte lehtë të flisje me të",
      "qeshëm shumë", "kaluam shumë mirë",
      "kemi shumë të përbashkëta", "është shumë e sjellshme",
      "është shumë interesante", "më vjen mirë që të njoha",
      "shkoi shumë mirë", "e kaluam bukur",
      "ishte argëtuese", "mbrëmja ishte e mrekullueshme",
      "është shumë simpatike", "ishin shumë të sjellshëm",
      "bisedat ishin interesante", "biseda ishte e këndshme",
      "u kënaqa shumë", "shumë më pëlqeu",
      "takimi ishte shumë i mirë",
      "ishin shumë të sjellshme", "ishin shumë të këndshme",
      "ishin të sjellshme",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nuk kishte kimi", "asnjë kimi",
      "nuk kemi asgjë të përbashkët", "nuk kemi shumë të përbashkëta",
      "nuk është tipi im", "nuk është për mua",
      "nuk më pëlqeu", "nuk u kënaqa",
      "takimi ishte i mërzitshëm", "biseda ishte e mërzitshme",
      "është shumë i mërzitshëm", "u ndjeva në siklet",
      "ishte e sikletshme", "ishte i pasjellshëm",
      "ishte e pasjellshme", "ishte i ftohtë",
      "takimi ishte i tmerrshëm", "ishte e tmerrshme",
      "është shumë i çuditshëm", "atmosferë e çuditshme",
      "nuk ishte asgjë e veçantë", "shkoi shumë keq",
      "nuk ishte argëtuese", "përvojë e pakëndshme",
      "ishte mërzitshëm", "nuk u përshtatëm",
      "është shumë e çuditshme", "nuk ishte këndshëm",
      "pa kimi", "biseda ishte e sikletshme",
      "Takimi ishte shumë i mërzitshëm.",
      "BISEDA ISHTE  SHUMË  E MËRZITSHME.",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "do të doja të takoheshim përsëri", "dua të takohemi përsëri",
      "do të doja ta shoh përsëri", "hajde të takoheshim përsëri",
      "shpresoj të takoheshim përsëri",
      "do doja të takohemi përsëri",
      "do të doja të takohesha përsëri me Anën",
      "do të doja ta shoh Markon përsëri",
      "do të doja ta përsërisim",
      "dua ta përsërisim",
      "takimi ishte i shkëlqyer, do të doja të takoheshim përsëri",
      "do të doja përsëri ta shoh",
      "do të doja ta takoj përsëri",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "nuk dua të takoheshim përsëri", "nuk dua ta shoh më",
      "nuk dua ta takoj më",
      "nuk dua takim tjetër",
      "një herë mjafton", "nuk ka kuptim të takoheshim përsëri",
      "nuk dua më të takoheshim",
      "nuk dua  të  takoheshim  përsëri",
      "nuk do të doja të takoheshim përsëri",
      "nuk dua përsëri të takoheshim",
      "nuk dua të takohesha përsëri me të",
      "Nuk dua ta përsërisim.",
      "nuk dua një takim tjetër",
      "NUK DUA TA PËRSËRISIM.",
      "Nuk dua  ta  përsërisim.",
      "nuk dua më ta shoh",
      "nuk do të doja ta shoh përsëri",
      "nuk do doja ta shoh përsëri",
      "nuk do të doja përsëri ta shoh",
      "nuk do doja të takoheshim përsëri",
      "nuk do të doja përsëri të takoheshim",
      "nuk do të doja ta përsërisim",
      "nuk do doja ta përsërisim",
      "nuk dua të takoheshim", "Nuk dua të takoheshim.",
      "nuk do doja të takoheshim", "nuk dua të takohemi",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("nuk dua të takohesha përsëri me Anën", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua të takohesha përsëri me Anën", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("nuk dua të takohesha përsëri me Markon", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("me Anën nuk dua të takohesha përsëri", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua të takohesha me Anën përsëri", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua të takohesha përsëri me Elonën", ["Elona"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua ta shoh Elonën përsëri", ["Elona"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua ta shoh Anën përsëri", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Anën nuk dua ta shoh përsëri", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua ta shoh Anën përsëri", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("nuk do të doja të takohesha përsëri me Anën", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua ta shoh Markon përsëri", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua të takohesha përsëri me Arbenin", ["Arben"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua ta shoh Arbenin përsëri", ["Arben"])).toBe(true);
    expect(againDeclineForCounterpart("do të doja të takohesha përsëri me Anën", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("nuk dua ta shoh filmin përsëri", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("nuk dua të takohesha më me Anën", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua të takohesha përsëri me Sarën", ["Sara"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua të takohesha përsëri me Sarën", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("nuk dua ta takoj Dritanin përsëri", ["Dritan"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua përsëri ta shoh Anën", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua më ta shoh Anën", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua të takohesha përsëri me vëllain", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("nuk do të doja ta shoh Anën përsëri", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("I don't want to meet Robin again", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("I don't want to meet Robin again", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("I don't want to meet Jon again", ["Jo"])).toBe(false);
    expect(feedbackOf("nuk do doja ta shoh Anën përsëri").again).toBe(false);
    expect(againDeclineForCounterpart("nuk do doja ta shoh Anën përsëri", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nuk do doja ta shoh Anën përsëri", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("nuk do doja përsëri ta shoh Anën", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nuk do doja përsëri ta shoh Anën", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("nuk do doja të takohesha përsëri me Anën", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("me Anën nuk do doja të takohesha përsëri", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nuk do doja të takohesha me Anën përsëri", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Anën nuk do doja ta shoh përsëri", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua të takohesha me Anën", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua të takohesha me Anën", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("me Anën nuk dua të takohesha", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua ta shoh Ana Marian përsëri", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua ta shoh Ana Marian përsëri", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("nuk dua të takohesha përsëri me Anën Hoxhën", ["Ana Hoxha"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua të takohesha përsëri me Anën Hoxhën", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("nuk dua ta shoh Mary Jane përsëri", ["Mary Jane"])).toBe(true);
    expect(againDeclineForCounterpart("nuk dua ta shoh Mary Jane përsëri", ["Mary"])).toBe(false);
    expect(againDeclineForCounterpart("nuk dua të takoheshim nesër", [])).toBe(false);
    expect(againDeclineForCounterpart("nuk dua të takohesha me Anën nesër", ["Ana"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["faleminderit përsëri", "neutral", false],
      ["përsëri faleminderit", "neutral", false],
      ["faleminderit shumë", "neutral", false],
      ["faleminderit", "neutral", false],
      ["nuk jam i sigurt nëse dua të takoheshim përsëri", "neutral", false],
      ["nuk e di nëse dua të takoheshim përsëri", "neutral", false],
      ["nuk jam e sigurt nëse dua të takoheshim përsëri", "neutral", false],
      ["ndoshta do të doja të takoheshim përsëri", "neutral", false],
      ["ndoshta do të takoheshim përsëri", "neutral", false],
      ["nuk e di nëse dua ta përsërisim", "neutral", false],
      ["Më pëlqeu shumë ushqimi.", "neutral", false],
      ["Më pëlqeu shumë kafeja.", "neutral", false],
      ["filmi më pëlqeu", "neutral", false],
      ["nuk ishte i mërzitshëm", "neutral", false],
      ["takimi nuk ishte i mërzitshëm", "neutral", false],
      ["nuk ishte i pasjellshëm", "neutral", false],
      ["nuk u ndjeva në siklet", "neutral", false],
      ["nuk ishte e tmerrshme", "neutral", false],
      ["filmi ishte i mërzitshëm", "neutral", false],
      ["ushqimi ishte i shkëlqyer", "neutral", false],
      ["moti ishte i bukur", "neutral", false],
      ["kamerieri ishte i pasjellshëm", "neutral", false],
      ["do të doja ta shoh filmin përsëri", "neutral", false],
      ["nuk dua ta shoh filmin përsëri", "neutral", false],
      ["jam i lodhur", "neutral", false],
      ["një kafe tjetër, ju lutem", "neutral", false],
      ["vjen nesër", "neutral", false],
      ["nuk e di", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["darka ishte e shkëlqyer", "neutral", false],
      ["takimi është nesër në shtatë", "neutral", false],
      ["filmi ishte interesant", "neutral", false],
      ["karrigia ishte e pakëndshme", "neutral", false],
      ["it was great, faleminderit", "positive", false],
      ["kafeja nuk më pëlqeu", "neutral", false],
      ["nuk është i çuditshëm", "neutral", false],
      ["muzika më pëlqeu", "neutral", false],
      ["nuk më pëlqeu kafeja", "neutral", false],
      ["Nuk më pëlqeu kjo kafe.", "neutral", false],
      ["Më pëlqeu shumë kjo kafe.", "neutral", false],
      ["kjo kafe më pëlqeu", "neutral", false],
      ["kjo kafe nuk më pëlqeu", "neutral", false],
      ["më pëlqeu ajo muzikë", "neutral", false],
      ["nuk më pëlqeu ky film", "neutral", false],
      ["Takimi nuk ishte shumë i mërzitshëm.", "neutral", false],
      ["BISEDA NUK ISHTE  SHUMË  E MËRZITSHME.", "neutral", false],
      ["Filmi ishte i këndshëm.", "neutral", false],
      ["Darka ishte shumë e mërzitshme.", "neutral", false],
      ["nuk dua të takoheshim nesër", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
