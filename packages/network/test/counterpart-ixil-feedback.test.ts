import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Ixil counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "nim b'a'n",
      "b'a'n",
      "b'a'n qak'u'l",
      "b'a'n yol tuch' winaq",
      "nim b'a'n yol tuch' winaq",
      "b'a'n ink'u'l",
      "nim b'a'n ink'u'l",
      "nim b'a'n winaq",
      "b'a'n winaq",
      "kuxh winaq",
      "nim kuxh winaq",
      "nim b'a'n, b'a'n ink'u'l",
      "b'a'n qak'u'l, b'a'n yol tuch' winaq",
      "kuxh winaq, b'a'n ink'u'l",
      "nim b'a'n winaq, b'a'n qak'u'l",
      "b'a'n, nim b'a'n",
      "nim b'a'n, nim b'a'n ink'u'l",
      "b'a'n yol tuch' winaq, kuxh winaq",
      "nim b'a'n winaq, b'a'n ink'u'l",
      "b'a'n ink'u'l, b'a'n",
      "nim b'a'n ink'u'l, nim b'a'n winaq",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ye' junxaj",
      "tal junxaj",
      "ye' b'a'n yol tuch' winaq",
      "ye' b'a'n",
      "ye' kuxh winaq",
      "ye' kuxh",
      "tx'u'j winaq",
      "nim tx'u'j winaq",
      "yaab' ink'u'l",
      "nim yaab' ink'u'l",
      "k'axk'ol",
      "nim sotz",
      "tal b'a'n",
      "sotz",
      "ye' b'a'n qak'u'l",
      "ye' b'a'n ink'u'l",
      "ye' b'a'n, yaab' ink'u'l",
      "ye' junxaj, ye' b'a'n yol tuch' winaq",
      "nim sotz, yaab' ink'u'l",
      "nim tx'u'j winaq, ye' kuxh",
      "tal b'a'n, tal junxaj",
      "yaab' ink'u'l, ye' junxaj",
      "ye' b'a'n ink'u'l, ye' kuxh winaq",
      "k'axk'ol, ye' b'a'n yol tuch' winaq",
      "tx'u'j winaq, ye' kuxh",
      "yaab' ink'u'l, ye' kuxh winaq",
      "tal b'a'n, ye' b'a'n yol tuch' winaq",
      "sotz, ye' kuxh",
      "nim yaab' ink'u'l, ye' kuxh winaq",
      "nim sotz, ye' junxaj",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "kuxh il junk'aal",
      "kuxh il",
      "kuxh il ana junk'aal",
      "kuxh il ana marie junk'aal",
      "kuxh yol tuch' ana junk'aal",
      "kuxh yol tuch' ana marie junk'aal",
      "kuxh yol tuch' junk'aal",
      "kuxh il alpha-beta junk'aal",
      "nim b'a'n, kuxh il",
      "kuxh il marko junk'aal",
      "kuxh yol tuch' marko junk'aal",
      "ye' ootz, peru kuxh il junk'aal",
      "tanchi, kuxh il junk'aal",
      "kuxh il ana vet junk'aal",
      "junk'aal kuxh",
      "nim b'a'n, kuxh il junk'aal",
      "b'a'n qak'u'l, kuxh il",
      "kuxh il josé junk'aal",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ye' kuxh il junk'aal",
      "ye' kuxh il",
      "ye' kuxh yol tuch' junk'aal",
      "ye' junk'aal",
      "junk'aal ye' kuxh",
      "ye'  kuxh il junk'aal",
      "nim b'a'n, peru ye' kuxh il junk'aal",
      "ye' kuxh il vet junk'aal",
      "ye'  kuxh yol tuch' junk'aal",
      "nim b'a'n, peru ye' kuxh il",
      "ye' junxaj, ye' kuxh il",
      "ye' kuxh il junk'aal vet",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ye' kuxh il ana junk'aal", ["Ana"]), "ye' kuxh il ana junk'aal").toBe(true);
    expect(againDeclineForCounterpart("ye' kuxh il ana junk'aal", ["Marko"]), "ye' kuxh il ana junk'aal").toBe(false);
    expect(againDeclineForCounterpart("ye' kuxh il marko junk'aal", ["Marko"]), "ye' kuxh il marko junk'aal").toBe(true);
    expect(againDeclineForCounterpart("ye' kuxh yol tuch' ana junk'aal", ["Ana"]), "ye' kuxh yol tuch' ana junk'aal").toBe(true);
    expect(againDeclineForCounterpart("ye' kuxh il ana marie junk'aal", ["Ana Marie"]), "ye' kuxh il ana marie junk'aal").toBe(true);
    expect(againDeclineForCounterpart("ye' kuxh yol tuch' ana marie junk'aal", ["Ana Marie"]), "ye' kuxh yol tuch' ana marie junk'aal").toBe(true);
    expect(againDeclineForCounterpart("ye' kuxh yol tuch' ana marie junk'aal", ["Ana"]), "ye' kuxh yol tuch' ana marie junk'aal").toBe(false);
    expect(againDeclineForCounterpart("ye' kuxh yol tuch' marko junk'aal", ["Marko"]), "ye' kuxh yol tuch' marko junk'aal").toBe(true);
    expect(againDeclineForCounterpart("ye' kuxh yol tuch' ana junk'aal", ["Marko"]), "ye' kuxh yol tuch' ana junk'aal").toBe(false);
    expect(againDeclineForCounterpart("ye' kuxh il josé junk'aal", ["José"]), "ye' kuxh il josé junk'aal").toBe(true);
    expect(againDeclineForCounterpart("ye' kuxh il josé junk'aal", ["Jos"]), "ye' kuxh il josé junk'aal").toBe(false);
    expect(againDeclineForCounterpart("ye' kuxh il josé junk'aal", ["José"]), "ye' kuxh il josé junk'aal").toBe(true);
    expect(againDeclineForCounterpart("ye' kuxh il robin junk'aal", ["Robin"]), "ye' kuxh il robin junk'aal").toBe(true);
    expect(againDeclineForCounterpart("ye' kuxh il robin junk'aal", ["Rob"]), "ye' kuxh il robin junk'aal").toBe(false);
    expect(againDeclineForCounterpart("ye' kuxh il jon junk'aal", ["Jo"]), "ye' kuxh il jon junk'aal").toBe(false);
    expect(againDeclineForCounterpart("kuxh il ana junk'aal", ["Ana"]), "kuxh il ana junk'aal").toBe(false);
    expect(againDeclineForCounterpart("ye' kuxh il pelikula junk'aal", ["Ana"]), "ye' kuxh il pelikula junk'aal").toBe(false);
    expect(againDeclineForCounterpart("ye' kuxh il intxutx junk'aal", ["Ana"]), "ye' kuxh il intxutx junk'aal").toBe(false);
    expect(againDeclineForCounterpart("ye' kuxh il junk'aal", ["Ana"]), "ye' kuxh il junk'aal").toBe(true);
    expect(againDeclineForCounterpart("ye' kuxh il marko junk'aal", ["Ana"]), "ye' kuxh il marko junk'aal").toBe(false);
    expect(againDeclineForCounterpart("ye' ootz, kuxh il ana junk'aal", ["Ana"]), "ye' ootz, kuxh il ana junk'aal").toBe(false);
    expect(againDeclineForCounterpart("ye' kuxh il alpha-beta junk'aal", ["Alpha-Beta"]), "ye' kuxh il alpha-beta junk'aal").toBe(true);
    expect(againDeclineForCounterpart("ye' kuxh il alpha-beta junk'aal", ["Beta"]), "ye' kuxh il alpha-beta junk'aal").toBe(false);
    expect(againDeclineForCounterpart("ye' kuxh il alpha-beta junk'aal", ["Alpha"]), "ye' kuxh il alpha-beta junk'aal").toBe(false);
    expect(againDeclineForCounterpart("ye' kuxh yol tuch' alpha-beta junk'aal", ["Alpha-Beta"]), "ye' kuxh yol tuch' alpha-beta junk'aal").toBe(true);
    expect(againDeclineForCounterpart("ye' kuxh yol tuch' alpha-beta junk'aal", ["Beta"]), "ye' kuxh yol tuch' alpha-beta junk'aal").toBe(false);
    expect(againDeclineForCounterpart("ye'  kuxh il ana junk'aal", ["Ana"]), "ye'  kuxh il ana junk'aal").toBe(true);
    expect(againDeclineForCounterpart("ye' kuxh yol tuch' intxutx junk'aal", ["Ana"]), "ye' kuxh yol tuch' intxutx junk'aal").toBe(false);
    expect(againDeclineForCounterpart("ye' kuxh il ana junk'aal", ["Ana", "Marko"]), "ye' kuxh il ana junk'aal").toBe(true);
    expect(againDeclineForCounterpart("ye' kuxh il ana marie junk'aal", ["Ana"]), "ye' kuxh il ana marie junk'aal").toBe(false);
    expect(againDeclineForCounterpart("ye' kuxh il inb'aal junk'aal", ["Marko"]), "ye' kuxh il inb'aal junk'aal").toBe(false);
    expect(againDeclineForCounterpart("ye' kuxh il ana vet junk'aal", ["Ana"]), "ye' kuxh il ana vet junk'aal").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["tanchi", "neutral", false],
      ["tanchi junk'aal", "neutral", false],
      ["tanchi, nim b'a'n", "positive", false],
      ["ye' ootz, kuxh il junk'aal", "neutral", false],
      ["ye' ootz kuxh il", "neutral", false],
      ["ye' ootz, kuxh il ana junk'aal", "neutral", false],
      ["kuxh il junk'aal, peru ye' ootz", "neutral", false],
      ["ye' ootz, peru kuxh il junk'aal", "neutral", true],
      ["ye' ootz, peru kuxh il ana junk'aal", "neutral", true],
      ["pelikula b'a'n", "neutral", false],
      ["pelikula ye' b'a'n", "neutral", false],
      ["pelikula nim b'a'n", "neutral", false],
      ["kape b'a'n", "neutral", false],
      ["kape ye' b'a'n", "neutral", false],
      ["wa' nim b'a'n", "neutral", false],
      ["wa' ye' b'a'n", "neutral", false],
      ["b'ix b'a'n", "neutral", false],
      ["jab'al ye' b'a'n", "neutral", false],
      ["kab'al b'a'n", "neutral", false],
      ["winaq tu kab'al b'a'n", "neutral", false],
      ["winaq tu kab'al ye' b'a'n", "neutral", false],
      ["b'ix ye' b'a'n", "neutral", false],
      ["kuxh kape", "neutral", false],
      ["kuxh pelikula", "neutral", false],
      ["kuxh b'ix", "neutral", false],
      ["ye' kuxh kape", "neutral", false],
      ["ye' kuxh b'ix", "neutral", false],
      ["ye' kuxh wa'", "neutral", false],
      ["kuxh il pelikula junk'aal", "neutral", false],
      ["kuxh yol tuch' b'ix junk'aal", "neutral", false],
      ["kuxh il intxutx junk'aal", "neutral", false],
      ["kuxh il inb'aal junk'aal", "neutral", false],
      ["ye' kuxh il intxutx junk'aal", "neutral", false],
      ["ye' kuxh yol tuch' intxutx junk'aal", "neutral", false],
      ["ye' yaab' ink'u'l", "neutral", false],
      ["ye' tx'u'j winaq", "neutral", false],
      ["saj aq'un", "neutral", false],
      ["saj tinxik tu kab'al", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
