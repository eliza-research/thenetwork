import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Pipil counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "suhsul yek",
      "yek",
      "yek pajpaki",
      "yek taketza iwan takat",
      "suhsul yek taketza iwan takat",
      "yek nemi",
      "suhsul yek nemi",
      "suhsul yek takat",
      "yek takat",
      "pajpaki takat",
      "suhsul pajpaki takat",
      "suhsul yek, yek nemi",
      "yek pajpaki, yek taketza iwan takat",
      "pajpaki takat, yek nemi",
      "suhsul yek takat, yek pajpaki",
      "yek, suhsul yek",
      "suhsul yek, suhsul yek nemi",
      "yek taketza iwan takat, pajpaki takat",
      "suhsul yek takat, yek nemi",
      "yek nemi, yek",
      "suhsul yek nemi, suhsul yek takat",
      "kalansin takat",
      "suhsul kalansin takat",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "tesu ikniw",
      "achi ikniw",
      "tesu yek taketza iwan takat",
      "tesu yek",
      "tesu yek takat",
      "tesu kalansin",
      "kwalani takat",
      "suhsul kwalani takat",
      "kukuya nemi",
      "suhsul kukuya nemi",
      "tayuwa",
      "suhsul kukuya",
      "achi yek",
      "kukuya",
      "tesu yek pajpaki",
      "tesu yek nemi",
      "tesu yek, kukuya nemi",
      "tesu ikniw, tesu yek taketza iwan takat",
      "suhsul kukuya, kukuya nemi",
      "suhsul kwalani takat, tesu kalansin",
      "achi yek, achi ikniw",
      "kukuya nemi, tesu ikniw",
      "tesu yek nemi, tesu yek takat",
      "tayuwa, tesu yek taketza iwan takat",
      "kwalani takat, tesu kalansin",
      "kukuya nemi, tesu yek takat",
      "achi yek, tesu yek taketza iwan takat",
      "kukuya, tesu kalansin",
      "suhsul kukuya nemi, tesu yek takat",
      "suhsul kukuya, tesu ikniw",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "senpa itta",
      "senpa itta",
      "senpa itta ana",
      "senpa itta ana marie",
      "senpa taketza iwan ana",
      "senpa taketza iwan ana marie",
      "senpa taketza iwan",
      "senpa itta alpha-beta",
      "suhsul yek, senpa itta",
      "senpa itta marko",
      "senpa taketza iwan marko",
      "weli, pero senpa itta",
      "tasujkamati, senpa itta",
      "senpa taketza iwan takat",
      "senpa taketza iwan takat",
      "suhsul yek, senpa itta",
      "yek pajpaki, senpa itta",
      "senpa itta josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "tesu senpa itta",
      "tesu itta",
      "tesu senpa taketza iwan",
      "tesu senpa",
      "senpa tesu itta",
      "tesu  senpa ittauk",
      "suhsul yek, pero tesu senpa itta",
      "tesu senpa taketza iwan takat",
      "tesu  senpa taketza iwan",
      "suhsul yek, pero tesu itta",
      "tesu ikniw, tesu itta",
      "tesu senpa itta takat",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("tesu senpa itta ana", ["Ana"]), "tesu senpa itta ana").toBe(true);
    expect(againDeclineForCounterpart("tesu senpa itta ana", ["Marko"]), "tesu senpa itta ana").toBe(false);
    expect(againDeclineForCounterpart("tesu senpa itta marko", ["Marko"]), "tesu senpa itta marko").toBe(true);
    expect(againDeclineForCounterpart("tesu senpa taketza iwan ana", ["Ana"]), "tesu senpa taketza iwan ana").toBe(true);
    expect(againDeclineForCounterpart("tesu senpa itta ana marie", ["Ana Marie"]), "tesu senpa itta ana marie").toBe(true);
    expect(againDeclineForCounterpart("tesu senpa taketza iwan ana marie", ["Ana Marie"]), "tesu senpa taketza iwan ana marie").toBe(true);
    expect(againDeclineForCounterpart("tesu senpa taketza iwan ana marie", ["Ana"]), "tesu senpa taketza iwan ana marie").toBe(false);
    expect(againDeclineForCounterpart("tesu senpa taketza iwan marko", ["Marko"]), "tesu senpa taketza iwan marko").toBe(true);
    expect(againDeclineForCounterpart("tesu senpa taketza iwan ana", ["Marko"]), "tesu senpa taketza iwan ana").toBe(false);
    expect(againDeclineForCounterpart("tesu senpa itta josé", ["José"]), "tesu senpa itta josé").toBe(true);
    expect(againDeclineForCounterpart("tesu senpa itta josé", ["Jos"]), "tesu senpa itta josé").toBe(false);
    expect(againDeclineForCounterpart("tesu senpa itta josé", ["José"]), "tesu senpa itta josé").toBe(true);
    expect(againDeclineForCounterpart("tesu senpa itta robin", ["Robin"]), "tesu senpa itta robin").toBe(true);
    expect(againDeclineForCounterpart("tesu senpa itta robin", ["Rob"]), "tesu senpa itta robin").toBe(false);
    expect(againDeclineForCounterpart("tesu senpa itta jon", ["Jo"]), "tesu senpa itta jon").toBe(false);
    expect(againDeclineForCounterpart("senpa itta ana", ["Ana"]), "senpa itta ana").toBe(false);
    expect(againDeclineForCounterpart("tesu senpa itta amat", ["Ana"]), "tesu senpa itta amat").toBe(false);
    expect(againDeclineForCounterpart("tesu senpa itta nunan", ["Ana"]), "tesu senpa itta nunan").toBe(false);
    expect(againDeclineForCounterpart("tesu senpa itta", ["Ana"]), "tesu senpa itta").toBe(true);
    expect(againDeclineForCounterpart("tesu senpa itta marko", ["Ana"]), "tesu senpa itta marko").toBe(false);
    expect(againDeclineForCounterpart("weli, senpa itta ana", ["Ana"]), "weli, senpa itta ana").toBe(false);
    expect(againDeclineForCounterpart("tesu senpa itta alpha-beta", ["Alpha-Beta"]), "tesu senpa itta alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("tesu senpa itta alpha-beta", ["Beta"]), "tesu senpa itta alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("tesu senpa itta alpha-beta", ["Alpha"]), "tesu senpa itta alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("tesu senpa taketza iwan alpha-beta", ["Alpha-Beta"]), "tesu senpa taketza iwan alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("tesu senpa taketza iwan alpha-beta", ["Beta"]), "tesu senpa taketza iwan alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("tesu  senpa ittauk ana", ["Ana"]), "tesu  senpa ittauk ana").toBe(true);
    expect(againDeclineForCounterpart("tesu senpa taketza iwan nunan", ["Ana"]), "tesu senpa taketza iwan nunan").toBe(false);
    expect(againDeclineForCounterpart("tesu senpa itta ana", ["Ana", "Marko"]), "tesu senpa itta ana").toBe(true);
    expect(againDeclineForCounterpart("tesu senpa itta ana marie", ["Ana"]), "tesu senpa itta ana marie").toBe(false);
    expect(againDeclineForCounterpart("tesu senpa itta nuteku", ["Marko"]), "tesu senpa itta nuteku").toBe(false);
    expect(againDeclineForCounterpart("tesu senpa taketza iwan josé", ["José"]), "tesu senpa taketza iwan josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["tasujkamati", "neutral", false],
      ["senpa tasujkamati", "neutral", false],
      ["tasujkamati, suhsul yek", "positive", false],
      ["weli, senpa itta", "neutral", false],
      ["weli itta ana", "neutral", false],
      ["weli, senpa itta ana", "neutral", false],
      ["senpa itta, pero weli", "neutral", false],
      ["weli, pero senpa itta", "neutral", true],
      ["weli, pero senpa itta ana", "neutral", true],
      ["amat yek", "neutral", false],
      ["amat kalansin", "neutral", false],
      ["amat tesu yek", "neutral", false],
      ["amat suhsul yek", "neutral", false],
      ["tamal yek", "neutral", false],
      ["tamal tesu yek", "neutral", false],
      ["apan suhsul yek", "neutral", false],
      ["apan tesu yek", "neutral", false],
      ["shuchit yek", "neutral", false],
      ["apan tesu yek", "neutral", false],
      ["kal yek", "neutral", false],
      ["takat tamal kal yek", "neutral", false],
      ["takat tamal kal tesu yek", "neutral", false],
      ["shuchit tesu yek", "neutral", false],
      ["yek tamal", "neutral", false],
      ["yek amat", "neutral", false],
      ["yek shuchit", "neutral", false],
      ["tesu yek tamal", "neutral", false],
      ["tesu yek shuchit", "neutral", false],
      ["tesu yek apan", "neutral", false],
      ["senpa itta amat", "neutral", false],
      ["senpa taketza iwan shuchit", "neutral", false],
      ["senpa itta nunan", "neutral", false],
      ["senpa itta nuteku", "neutral", false],
      ["tesu senpa itta nunan", "neutral", false],
      ["tesu senpa taketza iwan nunan", "neutral", false],
      ["tesu kukuya nemi", "neutral", false],
      ["tesu kwalani takat", "neutral", false],
      ["musta tekiti", "neutral", false],
      ["musta tik kal", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
