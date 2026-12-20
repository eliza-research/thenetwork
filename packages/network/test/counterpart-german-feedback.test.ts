import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("German counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "Es war toll", "es war großartig", "es war wunderbar", "es lief sehr gut",
      "wir haben viel gelacht", "ich hatte eine schöne Zeit", "man konnte gut mit ihr reden",
      "das Gespräch war flüssig", "die Chemie hat gestimmt", "es hat gefunkt",
      "sie ist bezaubernd", "er ist sehr sympathisch", "ich fand sie sehr nett",
      "mir hat das Gespräch gefallen", "gute Stimmung", "das Gespräch war toll",
      "es war angenehm", "sie ist toll", "ich habe es genossen",
      "wir hatten eine tolle Zeit", "es war schön", "er ist charmant",
      "wir haben uns gut verstanden", "ich fand es toll",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "keine Chemie", "die Chemie hat nicht gestimmt", "es hat nicht gefunkt",
      "wir haben uns nicht gut verstanden", "nichts gemeinsam", "nicht viel gemeinsam",
      "nicht mein Typ", "nicht für mich", "hat mir nicht gefallen",
      "es lief nicht gut", "es war nicht toll", "es war peinlich",
      "ich habe mich unwohl gefühlt", "er war unhöflich", "sie war grob",
      "es war langweilig", "das Gespräch war langweilig", "er war langweilig",
      "sie war komisch", "es war seltsam", "schlechte Stimmung",
      "es war mittelmäßig", "es war so lala", "es war nicht so toll",
      "es war schrecklich", "ich fand sie nicht sympathisch", "wenig gemeinsam",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "ich möchte sie wiedersehen", "ich würde ihn gern wiedersehen",
      "ich habe Lust, sie wiederzusehen", "wir sollten uns wiedersehen",
      "uns bald wiedersehen", "ich möchte ein weiteres Treffen",
      "machen wir das nochmal", "wir sehen uns wieder",
      "es war toll, ich möchte sie wiedersehen", "ich moechte sie wiedersehen",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("declines read as no again", () => {
    const decline = [
      "ich möchte ihn nicht wiedersehen", "ich will sie nicht mehr sehen",
      "keine Lust, ihn wiederzusehen", "ich würde sie lieber nicht wiedersehen",
      "ihn nie wieder sehen", "kein weiteres Treffen",
      "ich will niemanden mehr sehen", "wir sehen uns nicht wieder",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ich möchte Marie nicht wiedersehen", ["Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ich möchte Marie nicht wiedersehen", ["Paul"])).toBe(false);
    expect(againDeclineForCounterpart("keine Lust, Marie wiederzusehen", ["Marie"])).toBe(true);
    expect(againDeclineForCounterpart("ich möchte Joerg nicht wiedersehen", ["Jörg"])).toBe(true);
    expect(againDeclineForCounterpart("ich möchte Jörg nicht wiedersehen", ["Jörg"])).toBe(true);
    expect(againDeclineForCounterpart("ich möchte Marie wiedersehen", ["Marie"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["danke nochmal", "neutral", false],
      ["vielen Dank nochmal", "neutral", false],
      ["danke schön", "neutral", false],
      ["ich weiß nicht, ob ich ihn wiedersehen möchte", "neutral", false],
      ["ich bin nicht sicher, ob ich sie wiedersehen will", "neutral", false],
      ["es war nicht peinlich", "neutral", false],
      ["er war nicht unhöflich", "neutral", false],
      ["es war nicht langweilig", "neutral", false],
      ["es war nicht schrecklich", "neutral", false],
      ["das Essen war ausgezeichnet", "neutral", false],
      ["der Ort war toll", "neutral", false],
      ["mir hat das Restaurant nicht gefallen", "neutral", false],
      ["ich habe das Essen genossen", "neutral", false],
      ["ich habe den Film geliebt", "neutral", false],
      ["ich möchte in diese Bar zurück", "neutral", false],
      ["gut zu wissen", "neutral", false],
      ["mir ist langweilig", "neutral", false],
      ["der Stuhl war unbequem", "neutral", false],
      ["ich bin müde", "neutral", false],
      ["ich möchte den Film nicht wiedersehen", "neutral", false],
      ["ich möchte den Film wiedersehen", "neutral", false],
      ["es war schon spät", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["ich möchte einen Kaffee", "neutral", false],
      ["sie kommt morgen", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });

  // Review regressions: the named-decline patterns keep their regex escapes,
  // food and venue "gefallen" stays out of counterpart sentiment, and meeting
  // praise reaches the table even when the marker list does not spell it out.
  test.each([
    ["I don't want to meet Marie again.", ["Marie"], true],
    ["I don't want to see Marie again.", ["Paul"], false],
    ["I don't want to meet up with Marie again.", ["Marie"], true],
    ["I don't feel like meeting Marie again.", ["Marie"], true],
    ["I don't want to hang out with Marie again.", ["Marie"], true],
    ["Ich möchte Marie nicht wiedersehen.", ["Marie"], true],
    ["Ich möchte Marie nicht wiedersehen.", ["Paul"], false],
    ["ICH MOECHTE ANNA-LENA NICHT WIEDERSEHEN.", ["Anna-Lena"], true],
    ["Keine Lust, Anna-Lena wiederzusehen.", ["Anna-Lena"], true],
  ] as const)("targeted repeat decline: %s", (reply, names, expected) => {
    expect(againDeclineForCounterpart(reply, [...names])).toBe(expected);
  });

  test.each([
    ["Das Essen hat mir sehr gefallen.", "neutral"],
    ["Das Restaurant hat mir nicht gefallen.", "neutral"],
    ["Mir hat das Essen gefallen.", "neutral"],
    ["Mir hat das Restaurant gefallen.", "neutral"],
    ["Der Film hat mir gefallen.", "neutral"],
    ["Mir hat das Treffen gefallen.", "positive"],
    ["Es hat mir gefallen.", "positive"],
    ["Sie hat mir gefallen.", "positive"],
    ["Hat mir sehr gefallen.", "positive"],
    ["Hat mir nicht gefallen.", "negative"],
    ["Das Gespräch hat mir nicht gefallen.", "negative"],
    ["Das Treffen war toll.", "positive"],
    ["DER ABEND WAR FANTASTISCH!", "positive"],
    ["Das Treffen war fantastisch.", "positive"],
    ["Der Abend war toll.", "positive"],
    ["Sie ist nett.", "positive"],
    ["Er ist super.", "positive"],
    ["Leicht, mit ihr zu reden.", "positive"],
  ] as const)("counterpart sentiment: %s", (reply, expected) => {
    expect(feedbackOf(reply).sentiment).toBe(expected);
  });
});
