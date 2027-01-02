import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Yoruba counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "dara pupo",
      "dara",
      "inu wa dun",
      "o rorun lati ba soro",
      "o rorun gan lati ba soro",
      "inu mi dun",
      "inu mi dun pupo",
      "obinrin dara pupo",
      "obinrin dara",
      "obinrin lewa",
      "obinrin lewa pupo",
      "dara pupo, inu mi dun",
      "inu wa dun, o rorun lati ba soro",
      "obinrin lewa, inu mi dun",
      "obinrin dara pupo, inu wa dun",
      "dara, dara pupo",
      "dara pupo, inu mi dun pupo",
      "o rorun lati ba soro, obinrin lewa",
      "obinrin dara pupo, inu mi dun",
      "inu mi dun, dara",
      "inu mi dun pupo, obinrin dara pupo",
      "obinrin ni ayo",
      "obinrin ni ayo pupo",
      "dara gan",
      "obinrin dara gan",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ko si eniyan",
      "eniyan die",
      "o nira lati ba soro",
      "ko dara",
      "obinrin ko dara",
      "inu mi ko dun",
      "obinrin paro",
      "obinrin paro pupo",
      "ara mi ko ya",
      "ara mi ko ya rara",
      "o gbigbona",
      "ara mi ko ya rara",
      "dara die",
      "ara mi ko ya",
      "inu wa ko dun",
      "ko dara rara",
      "ko dara, ara mi ko ya",
      "ko si eniyan, o nira lati ba soro",
      "ara mi ko ya rara, ara mi ko ya",
      "obinrin paro pupo, inu mi ko dun",
      "dara die, eniyan die",
      "ara mi ko ya, ko si eniyan",
      "ko dara rara, obinrin ko dara",
      "o gbigbona, o nira lati ba soro",
      "obinrin paro, inu mi ko dun",
      "ara mi ko ya, obinrin ko dara",
      "dara die, o nira lati ba soro",
      "ara mi ko ya, inu mi ko dun",
      "ara mi ko ya rara, obinrin ko dara",
      "ara mi ko ya rara, ko si eniyan",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "a tun ri",
      "a tun ri",
      "mo fe tun ri ana",
      "mo fe tun ri ana marie",
      "mo fe tun soro pelu ana",
      "mo fe tun soro pelu ana marie",
      "a tun soro",
      "mo fe tun ri alpha-beta",
      "dara pupo, a tun ri",
      "mo fe tun ri marko",
      "mo fe tun soro pelu marko",
      "ko ye mi, sugbon a tun ri",
      "o dabo, a tun ri",
      "mo fe tun soro pelu obinrin",
      "mo fe tun soro pelu obinrin",
      "dara pupo, a tun ri",
      "inu wa dun, a tun ri",
      "mo fe tun ri josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "mi o fe tun ri e",
      "mi o fe tun ri e",
      "mi o fe tun soro",
      "mi o fe rara",
      "mi o fe tun soro",
      "mi  o fe tun ri e",
      "dara pupo, sugbon mi o fe tun ri e",
      "mi o fe tun soro pelu pelu obinrin",
      "mi  o fe tun soro",
      "dara pupo, sugbon mi o fe tun ri e",
      "ko si eniyan, mi o fe tun ri e",
      "mi o fe tun ri obinrin",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("mi o fe tun ri ana", ["Ana"]), "mi o fe tun ri ana").toBe(true);
    expect(againDeclineForCounterpart("mi o fe tun ri ana", ["Marko"]), "mi o fe tun ri ana").toBe(false);
    expect(againDeclineForCounterpart("mi o fe tun ri marko", ["Marko"]), "mi o fe tun ri marko").toBe(true);
    expect(againDeclineForCounterpart("mi o fe tun soro pelu ana", ["Ana"]), "mi o fe tun soro pelu ana").toBe(true);
    expect(againDeclineForCounterpart("mi o fe tun ri ana marie", ["Ana Marie"]), "mi o fe tun ri ana marie").toBe(true);
    expect(againDeclineForCounterpart("mi o fe tun soro pelu ana marie", ["Ana Marie"]), "mi o fe tun soro pelu ana marie").toBe(true);
    expect(againDeclineForCounterpart("mi o fe tun soro pelu ana marie", ["Ana"]), "mi o fe tun soro pelu ana marie").toBe(false);
    expect(againDeclineForCounterpart("mi o fe tun soro pelu marko", ["Marko"]), "mi o fe tun soro pelu marko").toBe(true);
    expect(againDeclineForCounterpart("mi o fe tun soro pelu ana", ["Marko"]), "mi o fe tun soro pelu ana").toBe(false);
    expect(againDeclineForCounterpart("mi o fe tun ri josé", ["José"]), "mi o fe tun ri josé").toBe(true);
    expect(againDeclineForCounterpart("mi o fe tun ri josé", ["Jos"]), "mi o fe tun ri josé").toBe(false);
    expect(againDeclineForCounterpart("mi o fe tun ri josé", ["José"]), "mi o fe tun ri josé").toBe(true);
    expect(againDeclineForCounterpart("mi o fe tun ri robin", ["Robin"]), "mi o fe tun ri robin").toBe(true);
    expect(againDeclineForCounterpart("mi o fe tun ri robin", ["Rob"]), "mi o fe tun ri robin").toBe(false);
    expect(againDeclineForCounterpart("mi o fe tun ri jon", ["Jo"]), "mi o fe tun ri jon").toBe(false);
    expect(againDeclineForCounterpart("mo fe tun ri ana", ["Ana"]), "mo fe tun ri ana").toBe(false);
    expect(againDeclineForCounterpart("mi o fe tun ri ede", ["Ana"]), "mi o fe tun ri ede").toBe(false);
    expect(againDeclineForCounterpart("mi o fe tun ri iya", ["Ana"]), "mi o fe tun ri iya").toBe(false);
    expect(againDeclineForCounterpart("mi o fe tun ri e", ["Ana"]), "mi o fe tun ri e").toBe(true);
    expect(againDeclineForCounterpart("mi o fe tun ri marko", ["Ana"]), "mi o fe tun ri marko").toBe(false);
    expect(againDeclineForCounterpart("ko ye mi, mo fe tun ri ana", ["Ana"]), "ko ye mi, mo fe tun ri ana").toBe(false);
    expect(againDeclineForCounterpart("mi o fe tun ri alpha-beta", ["Alpha-Beta"]), "mi o fe tun ri alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("mi o fe tun ri alpha-beta", ["Beta"]), "mi o fe tun ri alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mi o fe tun ri alpha-beta", ["Alpha"]), "mi o fe tun ri alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mi o fe tun soro pelu alpha-beta", ["Alpha-Beta"]), "mi o fe tun soro pelu alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("mi o fe tun soro pelu alpha-beta", ["Beta"]), "mi o fe tun soro pelu alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("mi o fe tun ri  ana", ["Ana"]), "mi o fe tun ri  ana").toBe(true);
    expect(againDeclineForCounterpart("mi o fe tun soro pelu iya", ["Ana"]), "mi o fe tun soro pelu iya").toBe(false);
    expect(againDeclineForCounterpart("mi o fe tun ri ana", ["Ana", "Marko"]), "mi o fe tun ri ana").toBe(true);
    expect(againDeclineForCounterpart("mi o fe tun ri ana marie", ["Ana"]), "mi o fe tun ri ana marie").toBe(false);
    expect(againDeclineForCounterpart("mi o fe tun ri baba", ["Marko"]), "mi o fe tun ri baba").toBe(false);
    expect(againDeclineForCounterpart("mi o fe tun soro pelu josé", ["José"]), "mi o fe tun soro pelu josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["o dabo", "neutral", false],
      ["o dabo", "neutral", false],
      ["ese pupo, o dabo", "neutral", false],
      ["o dabo, dara pupo", "positive", false],
      ["ko ye mi, a tun ri", "neutral", false],
      ["ko ye mi mo fe tun ri ana", "neutral", false],
      ["ko ye mi, mo fe tun ri ana", "neutral", false],
      ["a tun ri, sugbon ko ye mi", "neutral", false],
      ["ko ye mi, sugbon a tun ri", "neutral", true],
      ["ko ye mi, sugbon mo fe tun ri ana", "neutral", true],
      ["ede dara", "neutral", false],
      ["ede ni ayo", "neutral", false],
      ["ede ko dara", "neutral", false],
      ["ede dara pupo", "neutral", false],
      ["ounje dara", "neutral", false],
      ["ounje ko dara", "neutral", false],
      ["osupa dara pupo", "neutral", false],
      ["osupa ko dara", "neutral", false],
      ["ododo dara", "neutral", false],
      ["osupa ko dara", "neutral", false],
      ["ile dara", "neutral", false],
      ["obinrin ounje ile dara", "neutral", false],
      ["obinrin ounje ile ko dara", "neutral", false],
      ["ododo ko dara", "neutral", false],
      ["ounje dara", "neutral", false],
      ["ede dara", "neutral", false],
      ["ododo dara", "neutral", false],
      ["ounje ko dara", "neutral", false],
      ["ododo ko dara", "neutral", false],
      ["osupa ko dara", "neutral", false],
      ["mo fe tun ri ede", "neutral", false],
      ["mo fe tun soro pelu ododo", "neutral", false],
      ["mo fe tun ri iya", "neutral", false],
      ["mo fe tun ri baba", "neutral", false],
      ["mi o fe tun ri iya", "neutral", false],
      ["mi o fe tun soro pelu iya", "neutral", false],
      ["mi o se aisan", "neutral", false],
      ["obinrin ko paro", "neutral", false],
      ["eku owuro", "neutral", false],
      ["owuro ile", "neutral", false],
      ["bawo ni", "neutral", false],
      ["inu mi dun lati ri e", "neutral", false],
      ["o to ojo meta", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
