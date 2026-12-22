import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Ulwa counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "yamka palka",
      "yamka",
      "yamka diyamka",
      "yal karak yulnaka yamka",
      "yal karak yulnaka yamka palka",
      "yamka ka",
      "yamka ka palka",
      "yal yamka palka",
      "yal yamka",
      "yal diyamka",
      "yal diyamka palka",
      "yamka palka, yamka ka",
      "yamka diyamka, yal karak yulnaka yamka",
      "yal diyamka, yamka ka",
      "yal yamka palka, yamka diyamka",
      "yamka, yamka palka",
      "yamka palka, yamka ka palka",
      "yal karak yulnaka yamka, yal diyamka",
      "yal yamka palka, yamka ka",
      "yamka ka, yamka",
      "yamka ka palka, yal yamka palka",
      "yal audanaka",
      "yal audanaka palka",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "muih sa",
      "muih bisika",
      "yal karak yulnaka yamka sa",
      "yamka sa",
      "yal yamka sa",
      "audanaka sa",
      "yal dutka",
      "yal dutka palka",
      "dalaka ka",
      "dalaka ka palka",
      "suhpida",
      "dalaka palka",
      "yamka bisika",
      "dalaka",
      "yamka diyamka sa",
      "yamka ka sa",
      "yamka sa, dalaka ka",
      "muih sa, yal karak yulnaka yamka sa",
      "dalaka palka, dalaka ka",
      "yal dutka palka, audanaka sa",
      "yamka bisika, muih bisika",
      "dalaka ka, muih sa",
      "yamka ka sa, yal yamka sa",
      "suhpida, yal karak yulnaka yamka sa",
      "yal dutka, audanaka sa",
      "dalaka ka, yal yamka sa",
      "yamka bisika, yal karak yulnaka yamka sa",
      "dalaka, audanaka sa",
      "dalaka ka palka, yal yamka sa",
      "dalaka palka, muih sa",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "bûna talnaka",
      "bûna talnaka",
      "ana bûna talnaka",
      "ana marie bûna talnaka",
      "ana karak bûna yulnaka",
      "ana marie karak bûna yulnaka",
      "bûna yulnaka",
      "alpha-beta bûna talnaka",
      "yamka palka, bûna talnaka",
      "marko bûna talnaka",
      "marko karak bûna yulnaka",
      "dau pâlah, dapak bûna talnaka",
      "asing aslah, bûna talnaka",
      "yal karak bûna yulnaka",
      "yal karak bûna yulnaka",
      "yamka palka, bûna talnaka",
      "yamka diyamka, bûna talnaka",
      "josé bûna talnaka",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "bûna talnaka sa",
      "talnaka sa",
      "bûna yulnaka sa",
      "bûna sa",
      "talnaka bûna sa",
      "bûna  talnaka sa",
      "yamka palka, dapak bûna talnaka sa",
      "yal karak bûna yulnaka sa",
      "bûna  yulnaka sa",
      "yamka palka, dapak talnaka sa",
      "muih sa, talnaka sa",
      "yal bûna talnaka sa",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana bûna talnaka sa", ["Ana"]), "ana bûna talnaka sa").toBe(true);
    expect(againDeclineForCounterpart("ana bûna talnaka sa", ["Marko"]), "ana bûna talnaka sa").toBe(false);
    expect(againDeclineForCounterpart("marko bûna talnaka sa", ["Marko"]), "marko bûna talnaka sa").toBe(true);
    expect(againDeclineForCounterpart("ana karak bûna yulnaka sa", ["Ana"]), "ana karak bûna yulnaka sa").toBe(true);
    expect(againDeclineForCounterpart("ana marie bûna talnaka sa", ["Ana Marie"]), "ana marie bûna talnaka sa").toBe(true);
    expect(againDeclineForCounterpart("ana marie karak bûna yulnaka sa", ["Ana Marie"]), "ana marie karak bûna yulnaka sa").toBe(true);
    expect(againDeclineForCounterpart("ana marie karak bûna yulnaka sa", ["Ana"]), "ana marie karak bûna yulnaka sa").toBe(false);
    expect(againDeclineForCounterpart("marko karak bûna yulnaka sa", ["Marko"]), "marko karak bûna yulnaka sa").toBe(true);
    expect(againDeclineForCounterpart("ana karak bûna yulnaka sa", ["Marko"]), "ana karak bûna yulnaka sa").toBe(false);
    expect(againDeclineForCounterpart("josé bûna talnaka sa", ["José"]), "josé bûna talnaka sa").toBe(true);
    expect(againDeclineForCounterpart("josé bûna talnaka sa", ["Jos"]), "josé bûna talnaka sa").toBe(false);
    expect(againDeclineForCounterpart("josé bûna talnaka sa", ["José"]), "josé bûna talnaka sa").toBe(true);
    expect(againDeclineForCounterpart("robin bûna talnaka sa", ["Robin"]), "robin bûna talnaka sa").toBe(true);
    expect(againDeclineForCounterpart("robin bûna talnaka sa", ["Rob"]), "robin bûna talnaka sa").toBe(false);
    expect(againDeclineForCounterpart("jon bûna talnaka sa", ["Jo"]), "jon bûna talnaka sa").toBe(false);
    expect(againDeclineForCounterpart("ana bûna talnaka", ["Ana"]), "ana bûna talnaka").toBe(false);
    expect(againDeclineForCounterpart("ulnaka bûna talnaka sa", ["Ana"]), "ulnaka bûna talnaka sa").toBe(false);
    expect(againDeclineForCounterpart("mâmahki bûna talnaka sa", ["Ana"]), "mâmahki bûna talnaka sa").toBe(false);
    expect(againDeclineForCounterpart("bûna talnaka sa", ["Ana"]), "bûna talnaka sa").toBe(true);
    expect(againDeclineForCounterpart("marko bûna talnaka sa", ["Ana"]), "marko bûna talnaka sa").toBe(false);
    expect(againDeclineForCounterpart("dau pâlah, ana bûna talnaka", ["Ana"]), "dau pâlah, ana bûna talnaka").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta bûna talnaka sa", ["Alpha-Beta"]), "alpha-beta bûna talnaka sa").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta bûna talnaka sa", ["Beta"]), "alpha-beta bûna talnaka sa").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta bûna talnaka sa", ["Alpha"]), "alpha-beta bûna talnaka sa").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta karak bûna yulnaka sa", ["Alpha-Beta"]), "alpha-beta karak bûna yulnaka sa").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta karak bûna yulnaka sa", ["Beta"]), "alpha-beta karak bûna yulnaka sa").toBe(false);
    expect(againDeclineForCounterpart("ana  bûna talnaka sa", ["Ana"]), "ana  bûna talnaka sa").toBe(true);
    expect(againDeclineForCounterpart("mâmahki karak bûna yulnaka sa", ["Ana"]), "mâmahki karak bûna yulnaka sa").toBe(false);
    expect(againDeclineForCounterpart("ana bûna talnaka sa", ["Ana", "Marko"]), "ana bûna talnaka sa").toBe(true);
    expect(againDeclineForCounterpart("ana marie bûna talnaka sa", ["Ana"]), "ana marie bûna talnaka sa").toBe(false);
    expect(againDeclineForCounterpart("pâpanghki bûna talnaka sa", ["Marko"]), "pâpanghki bûna talnaka sa").toBe(false);
    expect(againDeclineForCounterpart("josé karak bûna yulnaka sa", ["José"]), "josé karak bûna yulnaka sa").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["asing aslah", "neutral", false],
      ["bûna asing aslah", "neutral", false],
      ["asing aslah, yamka palka", "positive", false],
      ["dau pâlah, bûna talnaka", "neutral", false],
      ["dau pâlah ana bûna talnaka", "neutral", false],
      ["dau pâlah, ana bûna talnaka", "neutral", false],
      ["bûna talnaka, dapak dau pâlah", "neutral", false],
      ["dau pâlah, dapak bûna talnaka", "neutral", true],
      ["dau pâlah, dapak ana bûna talnaka", "neutral", true],
      ["ulnaka yamka", "neutral", false],
      ["ulnaka audanaka", "neutral", false],
      ["ulnaka yamka sa", "neutral", false],
      ["ulnaka yamka palka", "neutral", false],
      ["kasna yamka", "neutral", false],
      ["kasna yamka sa", "neutral", false],
      ["kuma yamka palka", "neutral", false],
      ["kuma yamka sa", "neutral", false],
      ["pulu yamka", "neutral", false],
      ["kuma yamka sa", "neutral", false],
      ["ûka yamka", "neutral", false],
      ["yal kasna ûka yamka", "neutral", false],
      ["yal kasna ûka yamka sa", "neutral", false],
      ["pulu yamka sa", "neutral", false],
      ["yamka kasna", "neutral", false],
      ["yamka ulnaka", "neutral", false],
      ["yamka pulu", "neutral", false],
      ["yamka sa kasna", "neutral", false],
      ["yamka sa pulu", "neutral", false],
      ["yamka sa kuma", "neutral", false],
      ["ulnaka bûna talnaka", "neutral", false],
      ["pulu karak bûna yulnaka", "neutral", false],
      ["mâmahki bûna talnaka", "neutral", false],
      ["pâpanghki bûna talnaka", "neutral", false],
      ["mâmahki bûna talnaka sa", "neutral", false],
      ["mâmahki karak bûna yulnaka sa", "neutral", false],
      ["dalaka ka sa", "neutral", false],
      ["yal dutka sa", "neutral", false],
      ["mâka tukwanaka", "neutral", false],
      ["mâka ûka", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
