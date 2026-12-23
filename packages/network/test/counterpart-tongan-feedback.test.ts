import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Tongan counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "lelei aupito",
      "lelei",
      "lelei fakaofoofa",
      "fefine talanoa lelei",
      "fefine talanoa lelei aupito",
      "lelei fiefia",
      "lelei fiefia aupito",
      "fefine lelei aupito",
      "fefine lelei",
      "fefine fakaofoofa",
      "fefine fakaofoofa aupito",
      "lelei aupito, lelei fiefia",
      "lelei fakaofoofa, fefine talanoa lelei",
      "fefine fakaofoofa, lelei fiefia",
      "fefine lelei aupito, lelei fakaofoofa",
      "lelei, lelei aupito",
      "lelei aupito, lelei fiefia aupito",
      "fefine talanoa lelei, fefine fakaofoofa",
      "fefine lelei aupito, lelei fiefia",
      "lelei fiefia, lelei",
      "lelei fiefia aupito, fefine lelei aupito",
      "fefine fiefia",
      "fefine fiefia aupito",
      "lelei lahi",
      "fefine lelei lahi",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ikai ha tangata",
      "tangata siisi",
      "fefine talanoa kovi",
      "oku ikai ke lelei",
      "oku ikai ke lelei a e fefine",
      "oku ikai ke fiefia",
      "fefine loi",
      "fefine loi aupito",
      "puke",
      "puke aupito",
      "vela",
      "puke aupito",
      "lelei siisi",
      "puke",
      "oku ikai ke lelei fakaofoofa",
      "oku ikai ke lelei fiefia",
      "oku ikai ke lelei, puke",
      "ikai ha tangata, fefine talanoa kovi",
      "puke aupito, puke",
      "fefine loi aupito, oku ikai ke fiefia",
      "lelei siisi, tangata siisi",
      "puke, ikai ha tangata",
      "oku ikai ke lelei fiefia, oku ikai ke lelei a e fefine",
      "vela, fefine talanoa kovi",
      "fefine loi, oku ikai ke fiefia",
      "puke, oku ikai ke lelei a e fefine",
      "lelei siisi, fefine talanoa kovi",
      "puke, oku ikai ke fiefia",
      "puke aupito, oku ikai ke lelei a e fefine",
      "puke aupito, ikai ha tangata",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "e toe hau",
      "e toe hau",
      "e toe hau a ana",
      "e toe hau a ana marie",
      "e toe talanoa a ana",
      "e toe talanoa a ana marie",
      "e toe talanoa",
      "e toe hau a alpha-beta",
      "lelei aupito, e toe hau",
      "e toe hau a marko",
      "e toe talanoa a marko",
      "oku ikai mahino kiate au, ka e toe hau",
      "toki sio, e toe hau",
      "e toe talanoa a e fefine",
      "e toe talanoa a e fefine",
      "lelei aupito, e toe hau",
      "lelei fakaofoofa, e toe hau",
      "e toe hau a josé",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "e ikai ke toe hau",
      "e ikai ke toe hau",
      "e ikai ke toe talanoa",
      "oku ikai te u fiemau",
      "e ikai ke toe talanoa",
      "e  ikai ke toe hau",
      "lelei aupito, ka e ikai ke toe hau",
      "e ikai ke toe talanoa a a e fefine",
      "e  ikai ke toe talanoa",
      "lelei aupito, ka e ikai ke toe hau",
      "ikai ha tangata, e ikai ke toe hau",
      "e ikai ke toe hau a e fefine",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("e ikai ke toe hau a ana", ["Ana"]), "e ikai ke toe hau a ana").toBe(true);
    expect(againDeclineForCounterpart("e ikai ke toe hau a ana", ["Marko"]), "e ikai ke toe hau a ana").toBe(false);
    expect(againDeclineForCounterpart("e ikai ke toe hau a marko", ["Marko"]), "e ikai ke toe hau a marko").toBe(true);
    expect(againDeclineForCounterpart("e ikai ke toe talanoa a ana", ["Ana"]), "e ikai ke toe talanoa a ana").toBe(true);
    expect(againDeclineForCounterpart("e ikai ke toe hau a ana marie", ["Ana Marie"]), "e ikai ke toe hau a ana marie").toBe(true);
    expect(againDeclineForCounterpart("e ikai ke toe talanoa a ana marie", ["Ana Marie"]), "e ikai ke toe talanoa a ana marie").toBe(true);
    expect(againDeclineForCounterpart("e ikai ke toe talanoa a ana marie", ["Ana"]), "e ikai ke toe talanoa a ana marie").toBe(false);
    expect(againDeclineForCounterpart("e ikai ke toe talanoa a marko", ["Marko"]), "e ikai ke toe talanoa a marko").toBe(true);
    expect(againDeclineForCounterpart("e ikai ke toe talanoa a ana", ["Marko"]), "e ikai ke toe talanoa a ana").toBe(false);
    expect(againDeclineForCounterpart("e ikai ke toe hau a josé", ["José"]), "e ikai ke toe hau a josé").toBe(true);
    expect(againDeclineForCounterpart("e ikai ke toe hau a josé", ["Jos"]), "e ikai ke toe hau a josé").toBe(false);
    expect(againDeclineForCounterpart("e ikai ke toe hau a josé", ["José"]), "e ikai ke toe hau a josé").toBe(true);
    expect(againDeclineForCounterpart("e ikai ke toe hau a robin", ["Robin"]), "e ikai ke toe hau a robin").toBe(true);
    expect(againDeclineForCounterpart("e ikai ke toe hau a robin", ["Rob"]), "e ikai ke toe hau a robin").toBe(false);
    expect(againDeclineForCounterpart("e ikai ke toe hau a jon", ["Jo"]), "e ikai ke toe hau a jon").toBe(false);
    expect(againDeclineForCounterpart("e toe hau a ana", ["Ana"]), "e toe hau a ana").toBe(false);
    expect(againDeclineForCounterpart("ikai e toe hau a e lea", ["Ana"]), "ikai e toe hau a e lea").toBe(false);
    expect(againDeclineForCounterpart("e ikai ke toe hau a e fae", ["Ana"]), "e ikai ke toe hau a e fae").toBe(false);
    expect(againDeclineForCounterpart("e ikai ke toe hau", ["Ana"]), "e ikai ke toe hau").toBe(true);
    expect(againDeclineForCounterpart("e ikai ke toe hau a marko", ["Ana"]), "e ikai ke toe hau a marko").toBe(false);
    expect(againDeclineForCounterpart("oku ikai mahino kiate au, e toe hau a ana", ["Ana"]), "oku ikai mahino kiate au, e toe hau a ana").toBe(false);
    expect(againDeclineForCounterpart("e ikai ke toe hau a alpha-beta", ["Alpha-Beta"]), "e ikai ke toe hau a alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("e ikai ke toe hau a alpha-beta", ["Beta"]), "e ikai ke toe hau a alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("e ikai ke toe hau a alpha-beta", ["Alpha"]), "e ikai ke toe hau a alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("e ikai ke toe talanoa a alpha-beta", ["Alpha-Beta"]), "e ikai ke toe talanoa a alpha-beta").toBe(true);
    expect(againDeclineForCounterpart("e ikai ke toe talanoa a alpha-beta", ["Beta"]), "e ikai ke toe talanoa a alpha-beta").toBe(false);
    expect(againDeclineForCounterpart("e ikai ke toe hau a  ana", ["Ana"]), "e ikai ke toe hau a  ana").toBe(true);
    expect(againDeclineForCounterpart("e ikai ke toe talanoa a e fae", ["Ana"]), "e ikai ke toe talanoa a e fae").toBe(false);
    expect(againDeclineForCounterpart("e ikai ke toe hau a ana", ["Ana", "Marko"]), "e ikai ke toe hau a ana").toBe(true);
    expect(againDeclineForCounterpart("e ikai ke toe hau a ana marie", ["Ana"]), "e ikai ke toe hau a ana marie").toBe(false);
    expect(againDeclineForCounterpart("e ikai ke toe hau a e tamai", ["Marko"]), "e ikai ke toe hau a e tamai").toBe(false);
    expect(againDeclineForCounterpart("e ikai ke toe talanoa a josé", ["José"]), "e ikai ke toe talanoa a josé").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["toki sio", "neutral", false],
      ["alu a", "neutral", false],
      ["malo aupito, alu a", "neutral", false],
      ["toki sio, lelei aupito", "positive", false],
      ["oku ikai mahino kiate au, e toe hau", "neutral", false],
      ["oku ikai mahino kiate au e toe hau a ana", "neutral", false],
      ["oku ikai mahino kiate au, e toe hau a ana", "neutral", false],
      ["e toe hau, ka oku ikai mahino kiate au", "neutral", false],
      ["oku ikai mahino kiate au, ka e toe hau", "neutral", true],
      ["oku ikai mahino kiate au, ka e toe hau a ana", "neutral", true],
      ["lea lelei", "neutral", false],
      ["lea fiefia", "neutral", false],
      ["oku ikai ke lelei a e lea", "neutral", false],
      ["lea lelei aupito", "neutral", false],
      ["meakai lelei", "neutral", false],
      ["oku ikai ke lelei a e meakai", "neutral", false],
      ["mahina lelei aupito", "neutral", false],
      ["oku ikai ke lelei a e mahina", "neutral", false],
      ["matala lelei", "neutral", false],
      ["oku ikai ke lelei a e mahina", "neutral", false],
      ["fale lelei", "neutral", false],
      ["fefine meakai fale lelei", "neutral", false],
      ["fefine meakai fale oku ikai ke lelei", "neutral", false],
      ["oku ikai ke lelei a e matala", "neutral", false],
      ["lelei meakai", "neutral", false],
      ["lelei lea", "neutral", false],
      ["lelei matala", "neutral", false],
      ["oku ikai ke lelei meakai", "neutral", false],
      ["oku ikai ke lelei matala", "neutral", false],
      ["oku ikai ke lelei mahina", "neutral", false],
      ["e toe hau a e lea", "neutral", false],
      ["e toe talanoa a e matala", "neutral", false],
      ["e toe hau a e fae", "neutral", false],
      ["e toe hau a e tamai", "neutral", false],
      ["e ikai ke toe hau a e fae", "neutral", false],
      ["e ikai ke toe talanoa a e fae", "neutral", false],
      ["oku ikai ke puke", "neutral", false],
      ["oku ikai ke loi a e fefine", "neutral", false],
      ["malo tau mau e pongipongi ni", "neutral", false],
      ["pongipongi fale", "neutral", false],
      ["malo e lelei", "neutral", false],
      ["fiefia ke toe feiloaki mo koe", "neutral", false],
      ["nofo a", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
