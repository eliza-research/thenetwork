import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Poqomchi' counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "q'e' holohik",
      "holohik",
      "saq qak'ux",
      "holohik inq'orik ruuk' winaq",
      "q'e' holohik inq'orik ruuk' winaq",
      "saq nik'ux",
      "q'e' saq nik'ux",
      "q'e' holohik winaq",
      "holohik winaq",
      "inwaja' winaq",
      "q'e' inwaja' winaq",
      "q'e' holohik, saq nik'ux",
      "saq qak'ux, holohik inq'orik ruuk' winaq",
      "inwaja' winaq, saq nik'ux",
      "q'e' holohik winaq, saq qak'ux",
      "holohik, q'e' holohik",
      "q'e' holohik, q'e' saq nik'ux",
      "holohik inq'orik ruuk' winaq, inwaja' winaq",
      "q'e' holohik winaq, saq nik'ux",
      "saq nik'ux, holohik",
      "q'e' saq nik'ux, q'e' holohik winaq",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ma' junam ta",
      "ko'ol junam",
      "ma' holohik ta inq'orik ruuk' winaq",
      "ma' holohik ta",
      "ma' inwaja' ta winaq",
      "ma' inwaja' ta",
      "josq' winaq",
      "q'e' josq' winaq",
      "b'is nik'ux",
      "q'e' b'is nik'ux",
      "b'is",
      "q'e' kos",
      "ko'ol holohik",
      "kos",
      "ma' saq ta qak'ux",
      "ma' saq ta nik'ux",
      "ma' holohik ta, b'is nik'ux",
      "ma' junam ta, ma' holohik ta inq'orik ruuk' winaq",
      "q'e' kos, b'is nik'ux",
      "q'e' josq' winaq, ma' inwaja' ta",
      "ko'ol holohik, ko'ol junam",
      "b'is nik'ux, ma' junam ta",
      "ma' saq ta nik'ux, ma' inwaja' ta winaq",
      "b'is, ma' holohik ta inq'orik ruuk' winaq",
      "josq' winaq, ma' inwaja' ta",
      "b'is nik'ux, ma' inwaja' ta winaq",
      "ko'ol holohik, ma' holohik ta inq'orik ruuk' winaq",
      "kos, ma' inwaja' ta",
      "q'e' b'is nik'ux, ma' inwaja' ta winaq",
      "q'e' kos, ma' junam ta",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "inwaja' inwilow chik",
      "inwaja' inwilow",
      "inwaja' inwilow ana chik",
      "inwaja' inwilow ana marie chik",
      "inwaja' inq'orik ruuk' ana chik",
      "inwaja' inq'orik ruuk' ana marie chik",
      "inwaja' inq'orik ruuk' chik",
      "inwaja' inwilow alpha-beta chik",
      "q'e' holohik, inwaja' inwilow",
      "inwaja' inwilow marko chik",
      "inwaja' inq'orik ruuk' marko chik",
      "ma' inweta'am ta, pero inwaja' inwilow chik",
      "b'antiox, inwaja' inwilow chik",
      "inwaja' inwilow ana aqal chik",
      "chik inwaja'",
      "q'e' holohik, inwaja' inwilow chik",
      "saq qak'ux, inwaja' inwilow",
      "inwaja' inwilow josé chik",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ma' inwaja' ta inwilow chik",
      "ma' inwaja' ta inwilow",
      "ma' inwaja' ta inq'orik ruuk' chik",
      "ma' chik ta",
      "chik ma' inwaja' ta",
      "ma'  inwaja' ta inwilow chik",
      "q'e' holohik, pero ma' inwaja' ta inwilow chik",
      "ma' inwaja' ta inwilow aqal chik",
      "ma'  inwaja' ta inq'orik ruuk' chik",
      "q'e' holohik, pero ma' inwaja' ta inwilow",
      "ma' junam ta, ma' inwaja' ta inwilow",
      "ma' inwaja' ta inwilow chik aqal",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow ana chik", ["Ana"]), "ma' inwaja' ta inwilow ana chik").toBe(true);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow ana chik", ["Marko"]), "ma' inwaja' ta inwilow ana chik").toBe(false);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow marko chik", ["Marko"]), "ma' inwaja' ta inwilow marko chik").toBe(true);
    expect(againDeclineForCounterpart("ma' inwaja' ta inq'orik ruuk' ana chik", ["Ana"]), "ma' inwaja' ta inq'orik ruuk' ana chik").toBe(true);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow ana marie chik", ["Ana Marie"]), "ma' inwaja' ta inwilow ana marie chik").toBe(true);
    expect(againDeclineForCounterpart("ma' inwaja' ta inq'orik ruuk' ana marie chik", ["Ana Marie"]), "ma' inwaja' ta inq'orik ruuk' ana marie chik").toBe(true);
    expect(againDeclineForCounterpart("ma' inwaja' ta inq'orik ruuk' ana marie chik", ["Ana"]), "ma' inwaja' ta inq'orik ruuk' ana marie chik").toBe(false);
    expect(againDeclineForCounterpart("ma' inwaja' ta inq'orik ruuk' marko chik", ["Marko"]), "ma' inwaja' ta inq'orik ruuk' marko chik").toBe(true);
    expect(againDeclineForCounterpart("ma' inwaja' ta inq'orik ruuk' ana chik", ["Marko"]), "ma' inwaja' ta inq'orik ruuk' ana chik").toBe(false);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow josé chik", ["José"]), "ma' inwaja' ta inwilow josé chik").toBe(true);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow josé chik", ["Jos"]), "ma' inwaja' ta inwilow josé chik").toBe(false);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow josé chik", ["José"]), "ma' inwaja' ta inwilow josé chik").toBe(true);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow robin chik", ["Robin"]), "ma' inwaja' ta inwilow robin chik").toBe(true);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow robin chik", ["Rob"]), "ma' inwaja' ta inwilow robin chik").toBe(false);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow jon chik", ["Jo"]), "ma' inwaja' ta inwilow jon chik").toBe(false);
    expect(againDeclineForCounterpart("inwaja' inwilow ana chik", ["Ana"]), "inwaja' inwilow ana chik").toBe(false);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow pelikula chik", ["Ana"]), "ma' inwaja' ta inwilow pelikula chik").toBe(false);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow ninaa' chik", ["Ana"]), "ma' inwaja' ta inwilow ninaa' chik").toBe(false);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow chik", ["Ana"]), "ma' inwaja' ta inwilow chik").toBe(true);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow marko chik", ["Ana"]), "ma' inwaja' ta inwilow marko chik").toBe(false);
    expect(againDeclineForCounterpart("ma' inweta'am ta, inwaja' inwilow ana chik", ["Ana"]), "ma' inweta'am ta, inwaja' inwilow ana chik").toBe(false);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow alpha-beta chik", ["Alpha-Beta"]), "ma' inwaja' ta inwilow alpha-beta chik").toBe(true);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow alpha-beta chik", ["Beta"]), "ma' inwaja' ta inwilow alpha-beta chik").toBe(false);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow alpha-beta chik", ["Alpha"]), "ma' inwaja' ta inwilow alpha-beta chik").toBe(false);
    expect(againDeclineForCounterpart("ma' inwaja' ta inq'orik ruuk' alpha-beta chik", ["Alpha-Beta"]), "ma' inwaja' ta inq'orik ruuk' alpha-beta chik").toBe(true);
    expect(againDeclineForCounterpart("ma' inwaja' ta inq'orik ruuk' alpha-beta chik", ["Beta"]), "ma' inwaja' ta inq'orik ruuk' alpha-beta chik").toBe(false);
    expect(againDeclineForCounterpart("ma'  inwaja' ta inwilow ana chik", ["Ana"]), "ma'  inwaja' ta inwilow ana chik").toBe(true);
    expect(againDeclineForCounterpart("ma' inwaja' ta inq'orik ruuk' ninaa' chik", ["Ana"]), "ma' inwaja' ta inq'orik ruuk' ninaa' chik").toBe(false);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow ana chik", ["Ana", "Marko"]), "ma' inwaja' ta inwilow ana chik").toBe(true);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow ana marie chik", ["Ana"]), "ma' inwaja' ta inwilow ana marie chik").toBe(false);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow niq'ajaw chik", ["Marko"]), "ma' inwaja' ta inwilow niq'ajaw chik").toBe(false);
    expect(againDeclineForCounterpart("ma' inwaja' ta inwilow ana aqal chik", ["Ana"]), "ma' inwaja' ta inwilow ana aqal chik").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["b'antiox", "neutral", false],
      ["b'antiox chik", "neutral", false],
      ["b'antiox, q'e' holohik", "positive", false],
      ["ma' inweta'am ta, inwaja' inwilow chik", "neutral", false],
      ["ma' inweta'am ta inwaja' inwilow", "neutral", false],
      ["ma' inweta'am ta, inwaja' inwilow ana chik", "neutral", false],
      ["inwaja' inwilow chik, pero ma' inweta'am ta", "neutral", false],
      ["ma' inweta'am ta, pero inwaja' inwilow chik", "neutral", true],
      ["ma' inweta'am ta, pero inwaja' inwilow ana chik", "neutral", true],
      ["pelikula holohik", "neutral", false],
      ["pelikula ma' holohik ta", "neutral", false],
      ["pelikula q'e' holohik", "neutral", false],
      ["kape holohik", "neutral", false],
      ["kape ma' holohik ta", "neutral", false],
      ["wi'k q'e' holohik", "neutral", false],
      ["wi'k ma' holohik ta", "neutral", false],
      ["q'ojom holohik", "neutral", false],
      ["jab' ma' holohik ta", "neutral", false],
      ["paat holohik", "neutral", false],
      ["winaq pan paat holohik", "neutral", false],
      ["winaq pan paat ma' holohik ta", "neutral", false],
      ["q'ojom ma' holohik ta", "neutral", false],
      ["inwaja' kape", "neutral", false],
      ["inwaja' pelikula", "neutral", false],
      ["inwaja' q'ojom", "neutral", false],
      ["ma' inwaja' ta kape", "neutral", false],
      ["ma' inwaja' ta q'ojom", "neutral", false],
      ["ma' inwaja' ta wi'k", "neutral", false],
      ["inwaja' inwilow pelikula chik", "neutral", false],
      ["inwaja' inq'orik ruuk' q'ojom chik", "neutral", false],
      ["inwaja' inwilow ninaa' chik", "neutral", false],
      ["inwaja' inwilow niq'ajaw chik", "neutral", false],
      ["ma' inwaja' ta inwilow ninaa' chik", "neutral", false],
      ["ma' inwaja' ta inq'orik ruuk' ninaa' chik", "neutral", false],
      ["ma' b'is ta nik'ux", "neutral", false],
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
