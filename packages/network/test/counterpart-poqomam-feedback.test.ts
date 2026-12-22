import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Poqomam counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "nim kiroo",
      "kiroo",
      "suq qak'ux",
      "kiroo nq'orik ruuk' winaq",
      "nim kiroo nq'orik ruuk' winaq",
      "suq nuk'ux",
      "nim suq nuk'ux",
      "nim kiroo winaq",
      "kiroo winaq",
      "nuwaaj winaq",
      "nim nuwaaj winaq",
      "nim kiroo, suq nuk'ux",
      "suq qak'ux, kiroo nq'orik ruuk' winaq",
      "nuwaaj winaq, suq nuk'ux",
      "nim kiroo winaq, suq qak'ux",
      "kiroo, nim kiroo",
      "nim kiroo, nim suq nuk'ux",
      "kiroo nq'orik ruuk' winaq, nuwaaj winaq",
      "nim kiroo winaq, suq nuk'ux",
      "suq nuk'ux, kiroo",
      "nim suq nuk'ux, nim kiroo winaq",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ma' junam ta",
      "k'isiin junam",
      "ma' kiroo ta nq'orik ruuk' winaq",
      "ma' kiroo ta",
      "ma' nuwaaj ta winaq",
      "ma' nuwaaj ta",
      "josq' winaq",
      "nim josq' winaq",
      "b'is nuk'ux",
      "nim b'is nuk'ux",
      "b'is",
      "nim kos",
      "k'isiin kiroo",
      "kos",
      "ma' suq ta qak'ux",
      "ma' suq ta nuk'ux",
      "ma' kiroo ta, b'is nuk'ux",
      "ma' junam ta, ma' kiroo ta nq'orik ruuk' winaq",
      "nim kos, b'is nuk'ux",
      "nim josq' winaq, ma' nuwaaj ta",
      "k'isiin kiroo, k'isiin junam",
      "b'is nuk'ux, ma' junam ta",
      "ma' suq ta nuk'ux, ma' nuwaaj ta winaq",
      "b'is, ma' kiroo ta nq'orik ruuk' winaq",
      "josq' winaq, ma' nuwaaj ta",
      "b'is nuk'ux, ma' nuwaaj ta winaq",
      "k'isiin kiroo, ma' kiroo ta nq'orik ruuk' winaq",
      "kos, ma' nuwaaj ta",
      "nim b'is nuk'ux, ma' nuwaaj ta winaq",
      "nim kos, ma' junam ta",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "nuwaaj nwilow chik",
      "nuwaaj nwilow",
      "nuwaaj nwilow ana chik",
      "nuwaaj nwilow ana marie chik",
      "nuwaaj nq'orik ruuk' ana chik",
      "nuwaaj nq'orik ruuk' ana marie chik",
      "nuwaaj nq'orik ruuk' chik",
      "nuwaaj nwilow alpha-beta chik",
      "nim kiroo, nuwaaj nwilow",
      "nuwaaj nwilow marko chik",
      "nuwaaj nq'orik ruuk' marko chik",
      "ma' nuwehtaal ta, pero nuwaaj nwilow chik",
      "tiyoox, nuwaaj nwilow chik",
      "nuwaaj nwilow ana aqal chik",
      "chik nuwaaj",
      "nim kiroo, nuwaaj nwilow chik",
      "suq qak'ux, nuwaaj nwilow",
      "nuwaaj nwilow josé chik",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ma' nuwaaj ta nwilow chik",
      "ma' nuwaaj ta nwilow",
      "ma' nuwaaj ta nq'orik ruuk' chik",
      "ma' chik ta",
      "chik ma' nuwaaj ta",
      "ma'  nuwaaj ta nwilow chik",
      "nim kiroo, pero ma' nuwaaj ta nwilow chik",
      "ma' nuwaaj ta nwilow aqal chik",
      "ma'  nuwaaj ta nq'orik ruuk' chik",
      "nim kiroo, pero ma' nuwaaj ta nwilow",
      "ma' junam ta, ma' nuwaaj ta nwilow",
      "ma' nuwaaj ta nwilow chik aqal",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow ana chik", ["Ana"]), "ma' nuwaaj ta nwilow ana chik").toBe(true);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow ana chik", ["Marko"]), "ma' nuwaaj ta nwilow ana chik").toBe(false);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow marko chik", ["Marko"]), "ma' nuwaaj ta nwilow marko chik").toBe(true);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nq'orik ruuk' ana chik", ["Ana"]), "ma' nuwaaj ta nq'orik ruuk' ana chik").toBe(true);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow ana marie chik", ["Ana Marie"]), "ma' nuwaaj ta nwilow ana marie chik").toBe(true);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nq'orik ruuk' ana marie chik", ["Ana Marie"]), "ma' nuwaaj ta nq'orik ruuk' ana marie chik").toBe(true);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nq'orik ruuk' ana marie chik", ["Ana"]), "ma' nuwaaj ta nq'orik ruuk' ana marie chik").toBe(false);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nq'orik ruuk' marko chik", ["Marko"]), "ma' nuwaaj ta nq'orik ruuk' marko chik").toBe(true);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nq'orik ruuk' ana chik", ["Marko"]), "ma' nuwaaj ta nq'orik ruuk' ana chik").toBe(false);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow josé chik", ["José"]), "ma' nuwaaj ta nwilow josé chik").toBe(true);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow josé chik", ["Jos"]), "ma' nuwaaj ta nwilow josé chik").toBe(false);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow josé chik", ["José"]), "ma' nuwaaj ta nwilow josé chik").toBe(true);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow robin chik", ["Robin"]), "ma' nuwaaj ta nwilow robin chik").toBe(true);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow robin chik", ["Rob"]), "ma' nuwaaj ta nwilow robin chik").toBe(false);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow jon chik", ["Jo"]), "ma' nuwaaj ta nwilow jon chik").toBe(false);
    expect(againDeclineForCounterpart("nuwaaj nwilow ana chik", ["Ana"]), "nuwaaj nwilow ana chik").toBe(false);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow pelikula chik", ["Ana"]), "ma' nuwaaj ta nwilow pelikula chik").toBe(false);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow nutuut chik", ["Ana"]), "ma' nuwaaj ta nwilow nutuut chik").toBe(false);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow chik", ["Ana"]), "ma' nuwaaj ta nwilow chik").toBe(true);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow marko chik", ["Ana"]), "ma' nuwaaj ta nwilow marko chik").toBe(false);
    expect(againDeclineForCounterpart("ma' nuwehtaal ta, nuwaaj nwilow ana chik", ["Ana"]), "ma' nuwehtaal ta, nuwaaj nwilow ana chik").toBe(false);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow alpha-beta chik", ["Alpha-Beta"]), "ma' nuwaaj ta nwilow alpha-beta chik").toBe(true);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow alpha-beta chik", ["Beta"]), "ma' nuwaaj ta nwilow alpha-beta chik").toBe(false);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow alpha-beta chik", ["Alpha"]), "ma' nuwaaj ta nwilow alpha-beta chik").toBe(false);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nq'orik ruuk' alpha-beta chik", ["Alpha-Beta"]), "ma' nuwaaj ta nq'orik ruuk' alpha-beta chik").toBe(true);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nq'orik ruuk' alpha-beta chik", ["Beta"]), "ma' nuwaaj ta nq'orik ruuk' alpha-beta chik").toBe(false);
    expect(againDeclineForCounterpart("ma'  nuwaaj ta nwilow ana chik", ["Ana"]), "ma'  nuwaaj ta nwilow ana chik").toBe(true);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nq'orik ruuk' nutuut chik", ["Ana"]), "ma' nuwaaj ta nq'orik ruuk' nutuut chik").toBe(false);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow ana chik", ["Ana", "Marko"]), "ma' nuwaaj ta nwilow ana chik").toBe(true);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow ana marie chik", ["Ana"]), "ma' nuwaaj ta nwilow ana marie chik").toBe(false);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow nutaat chik", ["Marko"]), "ma' nuwaaj ta nwilow nutaat chik").toBe(false);
    expect(againDeclineForCounterpart("ma' nuwaaj ta nwilow ana aqal chik", ["Ana"]), "ma' nuwaaj ta nwilow ana aqal chik").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["tiyoox", "neutral", false],
      ["tiyoox chik", "neutral", false],
      ["tiyoox, nim kiroo", "positive", false],
      ["ma' nuwehtaal ta, nuwaaj nwilow chik", "neutral", false],
      ["ma' nuwehtaal ta nuwaaj nwilow", "neutral", false],
      ["ma' nuwehtaal ta, nuwaaj nwilow ana chik", "neutral", false],
      ["nuwaaj nwilow chik, pero ma' nuwehtaal ta", "neutral", false],
      ["ma' nuwehtaal ta, pero nuwaaj nwilow chik", "neutral", true],
      ["ma' nuwehtaal ta, pero nuwaaj nwilow ana chik", "neutral", true],
      ["pelikula kiroo", "neutral", false],
      ["pelikula ma' kiroo ta", "neutral", false],
      ["pelikula nim kiroo", "neutral", false],
      ["kape kiroo", "neutral", false],
      ["kape ma' kiroo ta", "neutral", false],
      ["wi'k nim kiroo", "neutral", false],
      ["wi'k ma' kiroo ta", "neutral", false],
      ["q'ojom kiroo", "neutral", false],
      ["jab' ma' kiroo ta", "neutral", false],
      ["paat kiroo", "neutral", false],
      ["winaq pan paat kiroo", "neutral", false],
      ["winaq pan paat ma' kiroo ta", "neutral", false],
      ["q'ojom ma' kiroo ta", "neutral", false],
      ["nuwaaj kape", "neutral", false],
      ["nuwaaj pelikula", "neutral", false],
      ["nuwaaj q'ojom", "neutral", false],
      ["ma' nuwaaj ta kape", "neutral", false],
      ["ma' nuwaaj ta q'ojom", "neutral", false],
      ["ma' nuwaaj ta wi'k", "neutral", false],
      ["nuwaaj nwilow pelikula chik", "neutral", false],
      ["nuwaaj nq'orik ruuk' q'ojom chik", "neutral", false],
      ["nuwaaj nwilow nutuut chik", "neutral", false],
      ["nuwaaj nwilow nutaat chik", "neutral", false],
      ["ma' nuwaaj ta nwilow nutuut chik", "neutral", false],
      ["ma' nuwaaj ta nq'orik ruuk' nutuut chik", "neutral", false],
      ["ma' b'is ta nuk'ux", "neutral", false],
      ["ma' josq' ta winaq", "neutral", false],
      ["aqal kamanik", "neutral", false],
      ["aqal kinb'e pan paat", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
