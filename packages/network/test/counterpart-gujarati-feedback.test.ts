import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Gujarati counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "ખૂબ સરસ હતું", "ખૂબ સરસ લાગ્યું",
      "ખૂબ મજા આવી", "તમને મળીને ખુશી થઈ",
      "વાત કરવી સરળ હતી", "વાતો ખૂબ સરસ હતી",
      "અમારું ખૂબ જામ્યું", "આપણામાં ઘણું સામાન્ય છે",
      "અમે ખૂબ હસ્યા", "તે ખૂબ દયાળુ છે",
      "તે ખૂબ રસપ્રદ છે", "મને આરામદાયક લાગ્યું",
      "સમય ખૂબ જલદી પસાર થયો", "ખૂબ સરસ સમય પસાર થયો",
      "મુલાકાત ખૂબ સરસ હતી", "વાતો રસપ્રદ હતી",
      "વાતચીત આરામદાયક હતી", "આપણે એકબીજા માટે યોગ્ય છીએ",
      "સમાન રુચિઓ છે", "તેને મળીને ખુશી થઈ",
      "મને ખૂબ સરસ લાગ્યું", "તમને મળીને ખૂબ ખુશી થઈ",
      "તે ખૂબ સારો માણસ છે", "શાનદાર હતું",
      "સરસ સમય પસાર થયો",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "અમારું જામ્યું નહીં", "આપણામાં કંઈ સામાન્ય નથી",
      "કોઈ કેમિસ્ટ્રી નથી", "આપણી વચ્ચે કોઈ કેમિસ્ટ્રી નથી",
      "સમાન રુચિઓ નથી", "વાતો સારી ન હતી",
      "તે મારા પ્રકારનો નથી", "મારા પ્રકારનો નથી",
      "મારી શૈલી નથી", "મને બિલકુલ ગમ્યું નહીં",
      "મને કંઈ ગમ્યું નહીં", "વાતો કંટાળાજનક હતી",
      "મુલાકાત કંટાળાજનક હતી", "કંટાળાજનક હતું",
      "મને અસહજ લાગ્યું", "વાતાવરણ વિચિત્ર હતું",
      "પરિસ્થિતિ વિચિત્ર હતી", "તે નમ્ર ન હતો",
      "તે અસભ્ય હતો", "તે ખૂબ અસભ્ય હતો",
      "મુલાકાત ખૂબ ખરાબ હતી", "ઠીક-ઠાક હતું",
      "વાત કરવા માટે કંઈ ન હતું", "વાતચીત આરામદાયક ન હતી",
      "મને તણાવ અનુભવાયો", "મને ગમ્યું નહીં",
      "મુલાકાત સરસ ન હતી", "તેની સાથે વાત કરવી મુશ્કેલ હતી",
      "વાતો ખૂબ કંટાળાજનક હતી", "મારા પ્રકારની નથી",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "ફરી મળવા માંગું છું", "ખુશીથી ફરી મળવા માંગું છું",
      "ફરી વાત કરવા માંગું છું", "તેને ફરી મળવા માંગું છું",
      "ana ને ફરી મળવા માંગું છું", "ana maria ને ફરી મળવા માંગું છું",
      "ખરેખર ફરી મળવા માંગું છું", "ફરી મળીએ",
      "આગલી વખતે ખુશીથી મળવા માંગું છું", "તમને ફરી મળવા માંગું છું",
      "ana સાથે ફરી વાત કરવા માંગું છું", "હું ફરી મળવા માંગું છું",
      "ફરી મળવાનું પસંદ કરીશ", "હું ana ને ફરી મળવા માંગું છું",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ફરી મળવા માંગતો નથી", "ફરીથી મળવા માંગતો નથી",
      "ફરી વાત કરવા માંગતો નથી", "તેને ફરી મળવા માંગતો નથી",
      "તમને ફરી મળવા માંગતો નથી", "એક વાર જ પૂરતું છે",
      "મારા માટે એક વાર જ પૂરતું છે", "ફરી મળવાની કોઈ યોજના નથી",
      "તેની સાથે ફરી વાત કરવા માંગતો નથી", "ફરી  મળવા માંગતો નથી",
      "ફરી વાત કરવા માંગતી નથી", "ફરી મળવા માંગતી નથી",
      "હું ફરી મળવા માંગતો નથી", "મને નથી લાગતું કે આપણે ફરી મળીશું",
      "બીજી મુલાકાત જોઈતી નથી", "ફરી મુલાકાત જોઈતી નથી",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana ને ફરી મળવા માંગતો નથી", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana ને ફરી મળવા માંગતો નથી", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("marko ને ફરી મળવા માંગતો નથી", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ફરી ana ને મળવા માંગતો નથી", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana સાથે ફરી વાત કરવા માંગતો નથી", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria ને ફરી મળવા માંગતો નથી", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria ને ફરી મળવા માંગતો નથી", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana maria ને ફરીથી મળવા માંગતો નથી", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("josé ને ફરી મળવા માંગતો નથી", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("josé ને ફરી મળવા માંગતો નથી", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("josé ને ફરી મળવા માંગતો નથી", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("robin ને ફરી મળવા માંગતો નથી", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robin ને ફરી મળવા માંગતો નથી", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jon ને ફરી મળવા માંગતો નથી", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ana ને ફરી મળવા માંગું છું", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ફરી ફિલ્મ જોવા માંગું છું", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ભાઈને ફરી મળવા માંગતો નથી", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("તમને ફરી મળવા માંગતો નથી", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("marko ને ફરી મળવા માંગતો નથી", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("minh ને ફરી મળવા માંગતો નથી", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("minh સાથે ફરી વાત કરવા માંગતો નથી", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("કદાચ ana ને ફરી મળવા માંગું છું", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("બહેનને ફરી મળવા માંગતો નથી", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("શ્રી ana ને ફરી મળવા માંગતો નથી", ["Ana"])).toBe(true);
  });

  test("a double-spaced counterpart name still matches its decline", () => {
    expect(againDeclineForCounterpart("ana maria ને ફરી મળવા માંગતો નથી", ["Ana  Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria ને ફરી મળવા માંગતો નથી", ["Ana\tMaria"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria ને ફરી મળવા માંગતો નથી", ["Ana  Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ana maria ને ફરી મળવા માંગતો નથી", ["Ana Maria"])).toBe(true);
  });

  test("feedbackOf scopes a named decline to the counterpart on file", () => {
    const declineMarko = "ખૂબ સરસ હતું, ana ને ફરી મળવા માંગું છું, પણ marko ને ફરી મળવા માંગતો નથી";
    expect(feedbackOf(declineMarko, ["Ana"]).sentiment).toBe("positive");
    expect(feedbackOf(declineMarko, ["Ana"]).again).toBe(true);
    expect(feedbackOf(declineMarko, [], ["Marko"]).again).toBe(true);
    expect(feedbackOf("marko ને ફરી મળવા માંગતો નથી", ["Ana"]).again).toBe(false);
    expect(feedbackOf("marko ને ફરી મળવા માંગતો નથી", ["Ana"]).notInterested).toBe(false);
    const declineAna = "ખૂબ સરસ હતું, ana ને ફરી મળવા માંગું છું, પણ ana ને ફરી મળવા માંગતો નથી";
    expect(feedbackOf(declineAna, ["Ana"]).sentiment).toBe("positive");
    expect(feedbackOf(declineAna, ["Ana"]).again).toBe(false);
    const declineAnaMaria = "ખૂબ સરસ હતું, ana maria ને ફરી મળવા માંગું છું, પણ ana maria ને ફરી મળવા માંગતો નથી";
    expect(feedbackOf(declineAnaMaria, ["Ana  Maria"]).again).toBe(false);
    expect(feedbackOf(declineAnaMaria, ["Ana"]).again).toBe(true);
    const unnamedDecline = "ખૂબ સરસ હતું, ફરી મળવા માંગું છું, પણ ફરી મળવા માંગતો નથી";
    expect(feedbackOf(unnamedDecline, ["Ana"]).again).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["આભાર", "neutral", false],
      ["ખૂબ આભાર", "neutral", false],
      ["તમારો ખૂબ આભાર", "neutral", false],
      ["ફરી આભાર", "neutral", false],
      ["કદાચ ફરી મળવા માંગું છું", "neutral", false],
      ["કદાચ ફરી મળીએ", "neutral", false],
      ["કદાચ ખુશીથી ફરી મળવા માંગું છું", "neutral", false],
      ["કદાચ ana ને ફરી મળવા માંગું છું", "neutral", false],
      ["ચોક્કસ નથી, ફરી મળવા માંગું છું", "neutral", false],
      ["ચોક્કસ નથી ફરી મળવા માંગું છું", "neutral", false],
      ["ચોક્કસ નથી, ana ને ફરી મળવા માંગું છું", "neutral", false],
      ["ફરી મળવા માંગું છું, પણ ચોક્કસ નથી", "neutral", false],
      ["ચોક્કસ નથી, ફરી વાત કરવા માંગું છું કે નહીં", "neutral", false],
      ["કદાચ ફરી વાત કરવા માંગું છું", "neutral", false],
      ["ચોક્કસ નથી, પણ ફરી મળવા માંગું છું", "neutral", true],
      ["ચોક્કસ નથી, પણ ana ને ફરી મળવા માંગું છું", "neutral", true],
      ["કૉફી ખૂબ સરસ હતી", "neutral", false],
      ["ખાવાનું ખૂબ સરસ હતું", "neutral", false],
      ["ફિલ્મ ખૂબ સરસ હતી", "neutral", false],
      ["ફિલ્મ કંટાળાજનક હતી", "neutral", false],
      ["સંગીત ખૂબ સરસ હતું", "neutral", false],
      ["હવામાન ખૂબ સરસ હતું", "neutral", false],
      ["હવામાન ખૂબ ખરાબ હતું", "neutral", false],
      ["સ્ટાફ ખૂબ દયાળુ હતો", "neutral", false],
      ["સ્ટાફ ખૂબ અસભ્ય હતો", "neutral", false],
      ["કર્મચારી ખૂબ દયાળુ હતો", "neutral", false],
      ["કર્મચારી ખૂબ અસભ્ય હતો", "neutral", false],
      ["રેસ્ટોરન્ટ ખૂબ સરસ હતું", "neutral", false],
      ["રેસ્ટોરન્ટ ખૂબ ખરાબ હતું", "neutral", false],
      ["ખુરશી ખૂબ સખત હતી", "neutral", false],
      ["મને કૉફી ગમે છે", "neutral", false],
      ["મને કૉફી ગમતી નથી", "neutral", false],
      ["મને સંગીત ગમે છે", "neutral", false],
      ["સંગીત સાંભળવું ગમે છે", "neutral", false],
      ["ફિલ્મ જોવી ગમે છે", "neutral", false],
      ["ફરી ફિલ્મ જોવા માંગું છું", "neutral", false],
      ["ભાઈને ફરી મળવા માંગતો નથી", "neutral", false],
      ["બહેનને ફરી મળવા માંગતો નથી", "neutral", false],
      ["વાતો કંટાળાજનક ન હતી", "neutral", false],
      ["મને અસહજ લાગ્યું નહીં", "neutral", false],
      ["તે અસભ્ય ન હતો", "neutral", false],
      ["પરિસ્થિતિ વિચિત્ર ન હતી", "neutral", false],
      ["મુલાકાત ખૂબ ખરાબ ન હતી", "neutral", false],
      ["હું થાક્યો છું", "neutral", false],
      ["મને ભૂખ લાગી છે", "neutral", false],
      ["કાલે કામ છે", "neutral", false],
      ["કાલે તમને મળીશ", "neutral", false],
      ["હું ઘરે જાઉં છું", "neutral", false],
      ["આજે વરસાદ પડે છે", "neutral", false],
      ["કાલે ફરી કામ છે", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
