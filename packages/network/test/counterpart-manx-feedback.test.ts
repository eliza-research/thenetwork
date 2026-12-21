import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Manx counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "va'n quaiyl yindyssagh", "va'n quaiyl braew",
      "va'n fastyr yindyssagh", "va'n co-loayrtys mie",
      "s'feer vie lhiam yn quaiyl", "s'feer vie lhiam yn co-loayrtys",
      "s'mie lhiam yn quaiyl dy feer", "hie eh dy mie eddyr ain",
      "ta monney cadjin ain",
      "s'assey loayrt rhyt", "s'assey loayrt riu",
      "va mee gennal meeiteil rhyt",
      "va mee gennal meeiteil riu",
      "ta mee cofurtagh rhyt",
      "hie dy chooilley nhee dy mie", "hie'n quaiyl dy mie",
      "t'ou caarjagh", "t'ou mie",
      "dooinney caarjagh oo",
      "va'n fastyr braew", "va'n quaiyl mie",
      "s'mie lhiam yn quaiyl",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "cha nel nhee erbee cadjin ain",
      "cha nel monney cadjin ain",
      "cha nel chemig eddyr ain", "cha row chemig eddyr ain",
      "cha haink shin ry-cheilley dy mie",
      "cha nee my horch oo",
      "cha mie lhiam yn quaiyl", "cha row yn quaiyl mie",
      "cha row mee gennal meeiteil rhyt",
      "s'doillee loayrt rhyt", "va oo mioosagh",
      "t'ou mioosagh", "cha row yn quaiyl yindyssagh",
      "cha hie'n quaiyl dy mie", "va mee neu-chofurtagh",
      "cha nel mee cofurtagh rhyt",
      "va'n quaiyl atçhimagh", "va'n co-loayrtys atçhimagh",
      "va'n quaiyl neu-ymmyrchagh", "va'n co-loayrtys neu-ymmyrchagh",
      "va'n quaiyl quaagh", "va'n aer neu-chofurtagh",
      "va'n aer quaagh", "va'n quaiyl mean",
      "va'n quaiyl cooidjagh", "cha mie lhiam yn co-loayrtys",
      "s'doillee loayrt riu", "cha nee yn sorch aym oo",
      "va'n fastyr atçhimagh", "va'n fastyr neu-ymmyrchagh",
      "cha row yn co-loayrtys mie",
      "cha row mee gennal meeiteil riu",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "baillym meeiteil rhyt reesht",
      "baillym meeiteil riu reesht",
      "baillym fakin oo reesht",
      "baillym fakin ana reesht",
      "baillym meeiteil rish ana reesht",
      "baillym meeiteil rish ana maria reesht",
      "baillym fakin ana maria reesht",
      "ta mee treishteil dy jigmayd ry-cheilley reesht",
      "jigmayd ry-cheilley reesht", "meeiteilmayd reesht",
      "baillym loayrt rhyt reesht",
      "baillym fakin alpha-beta reesht",
      "va'n quaiyl yindyssagh, baillym meeiteil rhyt reesht",
      "baillym fakin marko reesht",
      "baillym meeiteil rish marko reesht",
      "cha nel mee shickyr, agh baillym meeiteil rhyt reesht",
      "gura mie ayd, baillym meeiteil rhyt reesht",
      "baillym fakin ana reesht dy gerrid",
      "neem oo reesht",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "cha baillym meeiteil rhyt reesht",
      "cha baillym fakin oo reesht",
      "cha nel sym aym ayns meeiteil rhyt reesht",
      "cha baillym meeiteil riu reesht",
      "un cheayrt dy liooar", "cha nel feme aym er quaiyl elley",
      "cha  baillym meeiteil rhyt reesht",
      "hie dy chooilley nhee dy mie, agh cha baillym meeiteil rhyt reesht",
      "cha baillym meeiteil rhyt reesht dy gerrid",
      "cha nel  sym aym ayns meeiteil rhyt reesht",
      "va'n quaiyl yindyssagh, agh cha baillym meeiteil rhyt reesht",
      "cha nel nhee erbee cadjin ain, cha baillym meeiteil rhyt reesht",
      "cha nel sym aym ayns meeiteil riu reesht",
      "cha baillym fakin oo reesht dy gerrid",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("cha baillym fakin ana reesht", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("cha baillym fakin ana reesht", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("cha baillym fakin marko reesht", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("cha baillym meeiteil rish ana reesht", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("cha baillym meeiteil rish ana maria reesht", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("cha baillym fakin ana maria reesht", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("cha baillym fakin ana maria reesht", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("cha nel sym aym ayns meeiteil rish ana reesht", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("cha nel sym aym ayns meeiteil rish ana reesht", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("cha baillym fakin josé reesht", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("cha baillym fakin josé reesht", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("cha baillym fakin josé reesht", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("cha baillym fakin robin reesht", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("cha baillym fakin robin reesht", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("cha baillym fakin jon reesht", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("baillym fakin ana reesht", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("cha baillym fakin yn scannane reesht", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("cha baillym fakin my vraar reesht", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("cha baillym meeiteil rhyt reesht", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("cha baillym fakin marko reesht", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("cha nel mee shickyr, baillym fakin ana reesht", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("cha baillym fakin alpha-beta reesht", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("cha baillym fakin alpha-beta reesht", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("cha baillym fakin alpha-beta reesht", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("cha baillym meeiteil rish alpha-beta reesht", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("cha baillym meeiteil rish alpha-beta reesht", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("cha  baillym fakin ana reesht", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("cha baillym fakin my huyr reesht", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("cha baillym fakin ana reesht", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("cha baillym meeiteil rish ana maria reesht", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("cha baillym fakin my vraar reesht", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("cha baillym fakin ana reesht dy gerrid", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["gura mie", "neutral", false],
      ["gura mie ayd", "neutral", false],
      ["gura mie eu", "neutral", false],
      ["gura mie ayd reesht", "neutral", false],
      ["reesht gura mie ayd", "neutral", false],
      ["cha nel mee shickyr, baillym meeiteil rhyt reesht", "neutral", false],
      ["foddee meeiteilmayd reesht", "neutral", false],
      ["cha nel mee shickyr, baillym fakin ana reesht", "neutral", false],
      ["baillym meeiteil rhyt reesht, agh cha nel mee shickyr", "neutral", false],
      ["cha nel mee shickyr, agh baillym meeiteil rhyt reesht", "neutral", true],
      ["cha nel mee shickyr, agh baillym fakin ana reesht", "neutral", true],
      ["va'n scannane yindyssagh", "neutral", false],
      ["va'n scannane neu-ymmyrchagh", "neutral", false],
      ["va'n scannane atçhimagh", "neutral", false],
      ["va'n caffee mie", "neutral", false],
      ["va'n caffee atçhimagh", "neutral", false],
      ["va'n bee mie", "neutral", false],
      ["va'n bee atçhimagh", "neutral", false],
      ["va'n kiaull yindyssagh", "neutral", false],
      ["va'n emshir atçhimagh", "neutral", false],
      ["va'n boayl yindyssagh", "neutral", false],
      ["va'n skimmee caarjagh", "neutral", false],
      ["va'n skimmee mioosagh", "neutral", false],
      ["va'n stoyl neu-chofurtagh", "neutral", false],
      ["va'n kiaull neu-ymmyrchagh", "neutral", false],
      ["s'mie lhiam yn caffee", "neutral", false],
      ["cha mie lhiam yn caffee", "neutral", false],
      ["s'mie lhiam yn scannane", "neutral", false],
      ["s'mie lhiam yn kiaull", "neutral", false],
      ["cha mie lhiam yn scannane", "neutral", false],
      ["baillym fakin yn scannane reesht", "neutral", false],
      ["baillym clashtyn yn kiaull reesht", "neutral", false],
      ["baillym fakin my vraar reesht", "neutral", false],
      ["baillym fakin my huyr reesht", "neutral", false],
      ["cha baillym fakin my vraar reesht", "neutral", false],
      ["cha baillym fakin my huyr reesht", "neutral", false],
      ["cha row yn quaiyl neu-ymmyrchagh", "neutral", false],
      ["cha row yn co-loayrtys neu-ymmyrchagh", "neutral", false],
      ["cha row oo mioosagh", "neutral", false],
      ["cha row yn quaiyl quaagh", "neutral", false],
      ["cha row yn quaiyl atçhimagh", "neutral", false],
      ["cha row mee neu-chofurtagh", "neutral", false],
      ["ta mee skee", "neutral", false],
      ["ta accrys orrym", "neutral", false],
      ["neem obbyr mairagh", "neutral", false],
      ["neem oo mairagh", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
