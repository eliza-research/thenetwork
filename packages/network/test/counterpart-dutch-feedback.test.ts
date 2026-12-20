import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Dutch counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "Het was geweldig", "het was fantastisch", "het was heel leuk",
      "het was gezellig", "het ging heel goed", "we hebben veel gelachen",
      "ik heb me erg vermaakt", "ik heb het erg naar mijn zin gehad", "ik heb een leuke avond gehad",
      "makkelijk praten met haar", "het gesprek verliep vlot", "er was chemie",
      "er was een klik", "we hadden een klik", "het klikte meteen",
      "het klikte", "we begrepen elkaar meteen", "we konden het goed vinden",
      "zij is erg aardig", "hij is heel leuk", "ik vond haar erg aardig",
      "goede sfeer", "ik heb genoten", "zij is charmant",
      "Het klikte echt.", "er was echt een klik",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "geen chemie", "er was geen chemie", "er was geen klik",
      "het klikte niet", "we begrepen elkaar niet", "niets gemeen",
      "weinig gemeen", "niet mijn type", "hij is niet mijn type",
      "niet voor mij", "ik vond haar niet leuk", "zij beviel me niet",
      "het ging niet goed", "het ging slecht", "het was ongemakkelijk",
      "ik voelde me ongemakkelijk", "hij was onbeleefd", "zij was onvriendelijk",
      "het was saai", "het gesprek was saai", "hij is saai",
      "zij is raar", "het was raar", "slechte sfeer",
      "het was zo-zo", "het was verschrikkelijk", "het was niet leuk",
      // An intensifier before "niet" is part of the negative phrase, not
      // the positive "het klikte echt" inside it.
      "Het klikte echt niet.", "HET KLIKTE ECHT NIET.", "het klikte helemaal niet",
      "het klikte zeker niet", "het klikte totaal niet", "het klikte gewoon niet",
      "het klikte echt helemaal niet", "we begrepen elkaar echt niet",
      "we konden het echt niet vinden", "ik vond haar echt niet leuk",
      "ik vond haar niet echt leuk", "zij beviel me echt niet",
      "het ging echt niet goed", "het was echt niet leuk",
      "het was niet echt gezellig", "ik heb het echt niet naar mijn zin gehad",
      "er was geen echte klik", "er was niet echt een klik",
      "geen echte chemie", "er was geen goede sfeer",
      "niet echt mijn type", "niet echt voor mij",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "ik wil haar weer zien", "ik zou haar graag weer zien", "ik wil hem opnieuw zien",
      "ik wil haar nog een keer zien", "ik zou hem graag opnieuw ontmoeten", "laten we elkaar weer zien",
      "we moeten elkaar weer zien", "ik hoop dat we elkaar weer zien", "ik wil nog een afspraak",
      "laten we het nog een keer doen", "het was geweldig, ik wil haar weer zien",
      // A named repeat, including a two-word or hyphenated name.
      "ik wil Maria weer zien", "ik wil Anne Marie weer zien",
      "ik wil Mary-Jane weer zien", "ik zou Anne Marie graag weer zien",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("declines read as no again", () => {
    const decline = [
      "ik wil haar niet meer zien", "ik wil hem niet opnieuw zien", "ik zie haar liever niet meer",
      "ik wil niemand meer zien", "geen nieuwe afspraak", "ik wil geen nieuwe afspraak",
      "we zien elkaar niet meer", "ik ontmoet hem liever niet opnieuw",
      "ik wil haar echt niet meer zien", "ik wil hem helemaal niet opnieuw zien",
      "we zien elkaar echt niet meer", "ik zie haar liever echt niet meer",
      "ik wil echt niemand meer zien", "ik wil echt niet meer zien",
      // A two-word, hyphenated or particle name is still a decline,
      // not a miss: no pronoun row catches these.
      "ik wil Anne Marie niet meer zien", "ik wil Mary-Jane niet meer zien",
      "ik zie Anne Marie liever niet meer", "ik wil Anne Marie echt niet meer zien",
      "ik wil Jan van der Berg niet meer zien", "ik ontmoet Anne Marie liever niet opnieuw",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ik wil Maria niet meer zien", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ik wil Maria niet meer zien", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("ik zie Maria liever niet meer", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ik wil Renée niet meer zien", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("ik wil Maria niet opnieuw ontmoeten", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ik wil Maria weer zien", ["Maria"])).toBe(false);
    expect(againDeclineForCounterpart("ik wil Maria echt niet meer zien", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ik wil Maria echt niet meer zien", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("ik zie Maria liever echt niet meer", ["Maria"])).toBe(true);
    // Multi-token names keep the whole name: declining Anne Marie (or
    // Mary-Jane, or Jan van der Berg) declines that counterpart only,
    // and the stop words after the name are never swallowed into it.
    expect(againDeclineForCounterpart("ik wil Anne Marie niet meer zien", ["Anne Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ik wil Anne Marie niet meer zien", ["Marie"])).toBe(false);
    expect(againDeclineForCounterpart("ik wil Anne Marie niet meer zien", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("ik wil Mary-Jane niet meer zien", ["Mary-Jane"])).toBe(true);
    expect(againDeclineForCounterpart("ik wil Mary-Jane niet meer zien", ["Mary"])).toBe(false);
    expect(againDeclineForCounterpart("ik zie Anne Marie liever niet meer", ["Anne Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ik zie Anne Marie liever echt niet meer", ["Anne Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ik ontmoet Anne Marie liever niet opnieuw", ["Anne Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ik wil Anne Marie echt niet meer zien", ["Anne Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ik wil Anne Marie niet opnieuw ontmoeten", ["Anne Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ik wil Renée Marie niet meer zien", ["Renée Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ik wil Anne de Jong niet meer zien", ["Anne de Jong"])).toBe(true);
    expect(againDeclineForCounterpart("ik wil Jan van der Berg niet meer zien", ["Jan van der Berg"])).toBe(true);
    expect(againDeclineForCounterpart("ik wil Jan van der Berg niet meer zien", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("ik wil Mary-Jane van den Berg niet meer zien", ["Mary-Jane van den Berg"])).toBe(true);
    expect(againDeclineForCounterpart("ik wil Anne Marie weer zien", ["Anne Marie"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["nogmaals bedankt", "neutral", false],
      ["bedankt", "neutral", false],
      ["bedankt nog eens", "neutral", false],
      ["ik weet niet of ik haar weer wil zien", "neutral", false],
      ["ik weet niet zeker of ik hem opnieuw wil zien", "neutral", false],
      ["het was niet ongemakkelijk", "neutral", false],
      ["hij was niet onbeleefd", "neutral", false],
      ["het was niet saai", "neutral", false],
      ["het was niet verschrikkelijk", "neutral", false],
      ["het eten was heerlijk", "neutral", false],
      ["de plek was geweldig", "neutral", false],
      ["het restaurant beviel me niet", "neutral", false],
      ["ik vond het eten lekker", "neutral", false],
      ["ik vond de film leuk", "neutral", false],
      ["de film was saai", "neutral", false],
      ["de les was saai", "neutral", false],
      ["de film was geweldig", "neutral", false],
      ["de serveerster is aardig", "neutral", false],
      ["de leraar was onbeleefd", "neutral", false],
      ["ik wil terug naar deze bar", "neutral", false],
      ["goed om te weten", "neutral", false],
      ["ik verveel me", "neutral", false],
      ["de stoel was ongemakkelijk", "neutral", false],
      ["ik ben moe", "neutral", false],
      ["ik wil de film niet meer zien", "neutral", false],
      ["ik wil de film nog een keer zien", "neutral", false],
      ["het was al laat", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["ik wil een koffie", "neutral", false],
      ["zij komt morgen", "neutral", false],
      ["het was echt niet ongemakkelijk", "neutral", false],
      ["hij was echt niet onbeleefd", "neutral", false],
      ["het was niet echt saai", "neutral", false],
      ["er was geen slechte sfeer", "neutral", false],
      ["ik weet echt niet of ik haar weer wil zien", "neutral", false],
      // Article-led objects are not names, however many tokens follow.
      ["ik wil de serveerster niet meer zien", "neutral", false],
      ["ik wil het restaurant niet meer zien", "neutral", false],
      ["ik wil deze film niet meer zien", "neutral", false],
      ["ik wil de film weer zien", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
