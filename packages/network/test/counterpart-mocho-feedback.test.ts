import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Mocho' counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "jwis b'ahin",
      "b'ahin",
      "b'ahin qaq'ujul",
      "b'ahin took' toj winaq",
      "jwis b'ahin took' toj winaq",
      "b'ahin iq'ujul",
      "jwis b'ahin iq'ujul",
      "jwis b'ahin winaq",
      "b'ahin winaq",
      "alegre winaq",
      "jwis alegre winaq",
      "jwis b'ahin, b'ahin iq'ujul",
      "b'ahin qaq'ujul, b'ahin took' toj winaq",
      "alegre winaq, b'ahin iq'ujul",
      "jwis b'ahin winaq, b'ahin qaq'ujul",
      "b'ahin, jwis b'ahin",
      "jwis b'ahin, jwis b'ahin iq'ujul",
      "b'ahin took' toj winaq, alegre winaq",
      "jwis b'ahin winaq, b'ahin iq'ujul",
      "b'ahin iq'ujul, b'ahin",
      "jwis b'ahin iq'ujul, jwis b'ahin winaq",
      "b'ahini winaq",
      "jwis b'ahini winaq",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "mocho' kpalej",
      "wich kpalej",
      "mocho' b'ahin took' toj winaq",
      "mocho' b'ahin",
      "mocho' b'ahin winaq",
      "mocho' b'ahini",
      "jos winaq",
      "jwis jos winaq",
      "bitan iq'ujul",
      "jwis bitan iq'ujul",
      "aqbal",
      "jwis bitan",
      "wich b'ahin",
      "bitan",
      "mocho' b'ahin qaq'ujul",
      "mocho' b'ahin iq'ujul",
      "mocho' b'ahin, bitan iq'ujul",
      "mocho' kpalej, mocho' b'ahin took' toj winaq",
      "jwis bitan, bitan iq'ujul",
      "jwis jos winaq, mocho' b'ahini",
      "wich b'ahin, wich kpalej",
      "bitan iq'ujul, mocho' kpalej",
      "mocho' b'ahin iq'ujul, mocho' b'ahin winaq",
      "aqbal, mocho' b'ahin took' toj winaq",
      "jos winaq, mocho' b'ahini",
      "bitan iq'ujul, mocho' b'ahin winaq",
      "wich b'ahin, mocho' b'ahin took' toj winaq",
      "bitan, mocho' b'ahini",
      "jwis bitan iq'ujul, mocho' b'ahin winaq",
      "jwis bitan, mocho' kpalej",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "poxo' ila",
      "poxo' ila",
      "poxo' ila ana",
      "poxo' ila ana marie",
      "poxo' took' toj ana",
      "poxo' took' toj ana marie",
      "poxo' took' toj",
      "poxo' ila alpha-beta",
      "jwis b'ahin, poxo' ila",
      "poxo' ila marko",
      "poxo' took' toj marko",
      "ma'an, pero poxo' ila",
      "awa'q'ani, poxo' ila",
      "poxo' took' toj winaq",
      "poxo' took' toj winaq",
      "jwis b'ahin, poxo' ila",
      "b'ahin qaq'ujul, poxo' ila",
      "poxo' ila josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "mocho' poxo' ila",
      "mocho' ila",
      "mocho' poxo' took' toj",
      "mocho' poxo'",
      "poxo' mocho' ila",
      "mocho'  poxo' ilauk",
      "jwis b'ahin, pero mocho' poxo' ila",
      "mocho' poxo' took' toj winaq",
      "mocho'  poxo' took' toj",
      "jwis b'ahin, pero mocho' ila",
      "mocho' kpalej, mocho' ila",
      "mocho' poxo' ila winaq",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("mocho' poxo' ila ana", ["Ana"]), "mocho' poxo' ila ana").toBe(true);
    expect(againDeclineForCounterpart("mocho' poxo' ila ana", ["Marko"]), "mocho' poxo' ila ana").toBe(false);
    expect(againDeclineForCounterpart("mocho' poxo' ila marko", ["Marko"]), "mocho' poxo' ila marko").toBe(true);
    expect(againDeclineForCounterpart("mocho' poxo' took' toj ana", ["Ana"]), "mocho' poxo' took' toj ana").toBe(true);
    expect(againDeclineForCounterpart("mocho' poxo' ila ana marie", ["Ana Marie"]), "mocho' poxo' ila ana marie").toBe(true);
    expect(againDeclineForCounterpart("mocho' poxo' took' toj ana marie", ["Ana Marie"]), "mocho' poxo' took' toj ana marie").toBe(true);
    expect(againDeclineForCounterpart("mocho' poxo' took' toj ana marie", ["Ana"]), "mocho' poxo' took' toj ana marie").toBe(false);
    expect(againDeclineForCounterpart("mocho' poxo' took' toj marko", ["Marko"]), "mocho' poxo' took' toj marko").toBe(true);
    expect(againDeclineForCounterpart("mocho' poxo' took' toj ana", ["Marko"]), "mocho' poxo' took' toj ana").toBe(false);
    expect(againDeclineForCounterpart("mocho' poxo' ila josé", ["José"]), "mocho' poxo' ila josé").toBe(true);
    expect(againDeclineForCounterpart("mocho' poxo' ila josé", ["Jos"]), "mocho' poxo' ila josé").toBe(false);
    expect(againDeclineForCounterpart("mocho' poxo' ila josé", ["José"]), "mocho' poxo' ila josé").toBe(true);
    expect(againDeclineForCounterpart("mocho' poxo' ila robin", ["Robin"]), "mocho' poxo' ila robin").toBe(true);
    expect(againDeclineForCounterpart("mocho' poxo' ila robin", ["Rob"]), "mocho' poxo' ila robin").toBe(false);
    expect(againDeclineForCounterpart("mocho' poxo' ila jon", ["Jo"]), "mocho' poxo' ila jon").toBe(false);
    expect(againDeclineForCounterpart("poxo' ila ana", ["Ana"]), "poxo' ila ana").toBe(false);
    expect(againDeclineForCounterpart("mocho' poxo' ila tz'ib", ["Ana"]), "mocho' poxo' ila tz'ib").toBe(false);
    expect(againDeclineForCounterpart("mocho' poxo' ila mim", ["Ana"]), "mocho' poxo' ila mim").toBe(false);
    expect(againDeclineForCounterpart("mocho' poxo' ila", ["Ana"]), "mocho' poxo' ila").toBe(true);
    expect(againDeclineForCounterpart("mocho' poxo' ila marko", ["Ana"]), "mocho' poxo' ila marko").toBe(false);
    expect(againDeclineForCounterpart("ma'an, poxo' ila ana", ["Ana"]), "ma'an, poxo' ila ana").toBe(false);
    expect(againDeclineForCounterpart("mocho' poxo' ila alpha-beta", ["Alpha-Beta"]), "mocho' poxo' ila alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("mocho' poxo' ila alpha-beta", ["Beta"]), "mocho' poxo' ila alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mocho' poxo' ila alpha-beta", ["Alpha"]), "mocho' poxo' ila alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mocho' poxo' took' toj alpha-beta", ["Alpha-Beta"]), "mocho' poxo' took' toj alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("mocho' poxo' took' toj alpha-beta", ["Beta"]), "mocho' poxo' took' toj alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mocho'  poxo' ilauk ana", ["Ana"]), "mocho'  poxo' ilauk ana").toBe(true);
    expect(againDeclineForCounterpart("mocho' poxo' took' toj mim", ["Ana"]), "mocho' poxo' took' toj mim").toBe(false);
    expect(againDeclineForCounterpart("mocho' poxo' ila ana", ["Ana", "Marko"]), "mocho' poxo' ila ana").toBe(true);
    expect(againDeclineForCounterpart("mocho' poxo' ila ana marie", ["Ana"]), "mocho' poxo' ila ana marie").toBe(false);
    expect(againDeclineForCounterpart("mocho' poxo' ila waj", ["Marko"]), "mocho' poxo' ila waj").toBe(false);
    expect(againDeclineForCounterpart("mocho' poxo' took' toj josé", ["José"]), "mocho' poxo' took' toj josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["awa'q'ani", "neutral", false],
      ["poxo' awa'q'ani", "neutral", false],
      ["awa'q'ani, jwis b'ahin", "positive", false],
      ["ma'an, poxo' ila", "neutral", false],
      ["ma'an il ana", "neutral", false],
      ["ma'an, poxo' ila ana", "neutral", false],
      ["poxo' ila, pero ma'an", "neutral", false],
      ["ma'an, pero poxo' ila", "neutral", true],
      ["ma'an, pero poxo' ila ana", "neutral", true],
      ["tz'ib b'ahin", "neutral", false],
      ["tz'ib b'ahini", "neutral", false],
      ["tz'ib mocho' b'ahin", "neutral", false],
      ["tz'ib jwis b'ahin", "neutral", false],
      ["box b'ahin", "neutral", false],
      ["box mocho' b'ahin", "neutral", false],
      ["ja' jwis b'ahin", "neutral", false],
      ["ja' mocho' b'ahin", "neutral", false],
      ["jubej b'ahin", "neutral", false],
      ["ja' mocho' b'ahin", "neutral", false],
      ["nhaj b'ahin", "neutral", false],
      ["winaq box nhaj b'ahin", "neutral", false],
      ["winaq box nhaj mocho' b'ahin", "neutral", false],
      ["jubej mocho' b'ahin", "neutral", false],
      ["b'ahin box", "neutral", false],
      ["b'ahin tz'ib", "neutral", false],
      ["b'ahin jubej", "neutral", false],
      ["mocho' b'ahin box", "neutral", false],
      ["mocho' b'ahin jubej", "neutral", false],
      ["mocho' b'ahin ja'", "neutral", false],
      ["poxo' ila tz'ib", "neutral", false],
      ["poxo' took' toj jubej", "neutral", false],
      ["poxo' ila mim", "neutral", false],
      ["poxo' ila waj", "neutral", false],
      ["mocho' poxo' ila mim", "neutral", false],
      ["mocho' poxo' took' toj mim", "neutral", false],
      ["mocho' bitan iq'ujul", "neutral", false],
      ["mocho' jos winaq", "neutral", false],
      ["eqan ajal", "neutral", false],
      ["eqan ti nhaj", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
