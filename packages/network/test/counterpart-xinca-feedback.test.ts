import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Xinca counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "kepule tz'ama",
      "tz'ama",
      "tz'ama wirik",
      "tz'ama ixmi hina ayalha",
      "kepule tz'ama ixmi hina ayalha",
      "tz'ama imaka",
      "kepule tz'ama imaka",
      "kepule tz'ama ayalha",
      "tz'ama ayalha",
      "wirik ayalha",
      "kepule wirik ayalha",
      "kepule tz'ama, tz'ama imaka",
      "tz'ama wirik, tz'ama ixmi hina ayalha",
      "wirik ayalha, tz'ama imaka",
      "kepule tz'ama ayalha, tz'ama wirik",
      "tz'ama, kepule tz'ama",
      "kepule tz'ama, kepule tz'ama imaka",
      "tz'ama ixmi hina ayalha, wirik ayalha",
      "kepule tz'ama ayalha, tz'ama imaka",
      "tz'ama imaka, tz'ama",
      "kepule tz'ama imaka, kepule tz'ama ayalha",
      "ralh ayalha",
      "kepule ralh ayalha",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "hin hurak",
      "tuyu hurak",
      "hin tz'ama ixmi hina ayalha",
      "hin tz'ama",
      "hin tz'ama ayalha",
      "hin ralh",
      "wereke ayalha",
      "kepule wereke ayalha",
      "nama imaka",
      "kepule nama imaka",
      "müra",
      "kepule nama",
      "tuyu tz'ama",
      "nama",
      "hin tz'ama wirik",
      "hin tz'ama imaka",
      "hin tz'ama, nama imaka",
      "hin hurak, hin tz'ama ixmi hina ayalha",
      "kepule nama, nama imaka",
      "kepule wereke ayalha, hin ralh",
      "tuyu tz'ama, tuyu hurak",
      "nama imaka, hin hurak",
      "hin tz'ama imaka, hin tz'ama ayalha",
      "müra, hin tz'ama ixmi hina ayalha",
      "wereke ayalha, hin ralh",
      "nama imaka, hin tz'ama ayalha",
      "tuyu tz'ama, hin tz'ama ixmi hina ayalha",
      "nama, hin ralh",
      "kepule nama imaka, hin tz'ama ayalha",
      "kepule nama, hin hurak",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "alope piri",
      "alope piri",
      "alope piri ana",
      "alope piri ana marie",
      "alope ixmi hina ana",
      "alope ixmi hina ana marie",
      "alope ixmi hina",
      "alope piri alpha-beta",
      "kepule tz'ama, alope piri",
      "alope piri marko",
      "alope ixmi hina marko",
      "haa, xiki alope piri",
      "naka panata, alope piri",
      "alope ixmi hina ayalha",
      "alope ixmi hina ayalha",
      "kepule tz'ama, alope piri",
      "tz'ama wirik, alope piri",
      "alope piri josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "hin alope piri",
      "hin piri",
      "hin alope ixmi hina",
      "hin alope",
      "alope hin piri",
      "hin  alope piriuk",
      "kepule tz'ama, xiki hin alope piri",
      "hin alope ixmi hina ayalha",
      "hin  alope ixmi hina",
      "kepule tz'ama, xiki hin piri",
      "hin hurak, hin piri",
      "hin alope piri ayalha",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("hin alope piri ana", ["Ana"]), "hin alope piri ana").toBe(true);
    expect(againDeclineForCounterpart("hin alope piri ana", ["Marko"]), "hin alope piri ana").toBe(false);
    expect(againDeclineForCounterpart("hin alope piri marko", ["Marko"]), "hin alope piri marko").toBe(true);
    expect(againDeclineForCounterpart("hin alope ixmi hina ana", ["Ana"]), "hin alope ixmi hina ana").toBe(true);
    expect(againDeclineForCounterpart("hin alope piri ana marie", ["Ana Marie"]), "hin alope piri ana marie").toBe(true);
    expect(againDeclineForCounterpart("hin alope ixmi hina ana marie", ["Ana Marie"]), "hin alope ixmi hina ana marie").toBe(true);
    expect(againDeclineForCounterpart("hin alope ixmi hina ana marie", ["Ana"]), "hin alope ixmi hina ana marie").toBe(false);
    expect(againDeclineForCounterpart("hin alope ixmi hina marko", ["Marko"]), "hin alope ixmi hina marko").toBe(true);
    expect(againDeclineForCounterpart("hin alope ixmi hina ana", ["Marko"]), "hin alope ixmi hina ana").toBe(false);
    expect(againDeclineForCounterpart("hin alope piri josé", ["José"]), "hin alope piri josé").toBe(true);
    expect(againDeclineForCounterpart("hin alope piri josé", ["Jos"]), "hin alope piri josé").toBe(false);
    expect(againDeclineForCounterpart("hin alope piri josé", ["José"]), "hin alope piri josé").toBe(true);
    expect(againDeclineForCounterpart("hin alope piri robin", ["Robin"]), "hin alope piri robin").toBe(true);
    expect(againDeclineForCounterpart("hin alope piri robin", ["Rob"]), "hin alope piri robin").toBe(false);
    expect(againDeclineForCounterpart("hin alope piri jon", ["Jo"]), "hin alope piri jon").toBe(false);
    expect(againDeclineForCounterpart("alope piri ana", ["Ana"]), "alope piri ana").toBe(false);
    expect(againDeclineForCounterpart("hin alope piri narilahi", ["Ana"]), "hin alope piri narilahi").toBe(false);
    expect(againDeclineForCounterpart("hin alope piri nana", ["Ana"]), "hin alope piri nana").toBe(false);
    expect(againDeclineForCounterpart("hin alope piri", ["Ana"]), "hin alope piri").toBe(true);
    expect(againDeclineForCounterpart("hin alope piri marko", ["Ana"]), "hin alope piri marko").toBe(false);
    expect(againDeclineForCounterpart("haa, alope piri ana", ["Ana"]), "haa, alope piri ana").toBe(false);
    expect(againDeclineForCounterpart("hin alope piri alpha-beta", ["Alpha-Beta"]), "hin alope piri alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("hin alope piri alpha-beta", ["Beta"]), "hin alope piri alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("hin alope piri alpha-beta", ["Alpha"]), "hin alope piri alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("hin alope ixmi hina alpha-beta", ["Alpha-Beta"]), "hin alope ixmi hina alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("hin alope ixmi hina alpha-beta", ["Beta"]), "hin alope ixmi hina alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("hin  alope piriuk ana", ["Ana"]), "hin  alope piriuk ana").toBe(true);
    expect(againDeclineForCounterpart("hin alope ixmi hina nana", ["Ana"]), "hin alope ixmi hina nana").toBe(false);
    expect(againDeclineForCounterpart("hin alope piri ana", ["Ana", "Marko"]), "hin alope piri ana").toBe(true);
    expect(againDeclineForCounterpart("hin alope piri ana marie", ["Ana"]), "hin alope piri ana marie").toBe(false);
    expect(againDeclineForCounterpart("hin alope piri tata", ["Marko"]), "hin alope piri tata").toBe(false);
    expect(againDeclineForCounterpart("hin alope ixmi hina josé", ["José"]), "hin alope ixmi hina josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["naka panata", "neutral", false],
      ["alope naka panata", "neutral", false],
      ["naka panata, kepule tz'ama", "positive", false],
      ["haa, alope piri", "neutral", false],
      ["haa piri ana", "neutral", false],
      ["haa, alope piri ana", "neutral", false],
      ["alope piri, xiki haa", "neutral", false],
      ["haa, xiki alope piri", "neutral", true],
      ["haa, xiki alope piri ana", "neutral", true],
      ["narilahi tz'ama", "neutral", false],
      ["narilahi ralh", "neutral", false],
      ["narilahi hin tz'ama", "neutral", false],
      ["narilahi kepule tz'ama", "neutral", false],
      ["xuka tz'ama", "neutral", false],
      ["xuka hin tz'ama", "neutral", false],
      ["xancaru kepule tz'ama", "neutral", false],
      ["xancaru hin tz'ama", "neutral", false],
      ["tuhlu tz'ama", "neutral", false],
      ["xancaru hin tz'ama", "neutral", false],
      ["maku tz'ama", "neutral", false],
      ["ayalha xuka maku tz'ama", "neutral", false],
      ["ayalha xuka maku hin tz'ama", "neutral", false],
      ["tuhlu hin tz'ama", "neutral", false],
      ["tz'ama xuka", "neutral", false],
      ["tz'ama narilahi", "neutral", false],
      ["tz'ama tuhlu", "neutral", false],
      ["hin tz'ama xuka", "neutral", false],
      ["hin tz'ama tuhlu", "neutral", false],
      ["hin tz'ama xancaru", "neutral", false],
      ["alope piri narilahi", "neutral", false],
      ["alope ixmi hina tuhlu", "neutral", false],
      ["alope piri nana", "neutral", false],
      ["alope piri tata", "neutral", false],
      ["hin alope piri nana", "neutral", false],
      ["hin alope ixmi hina nana", "neutral", false],
      ["hin nama imaka", "neutral", false],
      ["hin wereke ayalha", "neutral", false],
      ["pari amuka", "neutral", false],
      ["pari maku", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
