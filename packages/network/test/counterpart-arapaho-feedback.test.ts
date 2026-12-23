import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Arapaho counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "henee3neehii3eti'",
      "hii3eti'",
      "hoonobeihinoo",
      "heenetiit hii3eti'",
      "heenetiit henee3neehii3eti'",
      "biixoo3e3en",
      "henee3neebiixoo3e3en",
      "hisei henee3neehii3eiht",
      "hisei hii3eiht",
      "hisei hii3eiht",
      "hisei henee3neehii3eiht",
      "henee3neehii3eti', biixoo3e3en",
      "hoonobeihinoo, heenetiit hii3eti'",
      "hisei hii3eiht, biixoo3e3en",
      "hisei henee3neehii3eiht, hoonobeihinoo",
      "hii3eti', henee3neehii3eti'",
      "henee3neehii3eti', henee3neebiixoo3e3en",
      "heenetiit hii3eti', hisei hii3eiht",
      "hisei henee3neehii3eiht, biixoo3e3en",
      "biixoo3e3en, hii3eti'",
      "henee3neebiixoo3e3en, hisei henee3neehii3eiht",
      "hisei hii3eiht",
      "hisei henee3neehii3eiht",
      "tesni'i3ecoonoo",
      "hisei henee3neehii3eiht",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "teneeneihinoo",
      "hisei hookeciihit",
      "heenetiit hoowi3eti",
      "hoowi3eti",
      "hisei hoowuui3eih",
      "neihoowbiixoo3e3en",
      "hisei hoowuui3eih",
      "heesowobeihinoo",
      "noonoxoo3esowobeihinoo",
      "teneeneihinoo",
      "henee3neeteneeneihinoo",
      "beenhehe' hii3eti'",
      "neihoowonobeihi",
      "hoowhenee3neehii3eti",
      "hoowi3eti, heesowobeihinoo",
      "teneeneihinoo, heenetiit hoowi3eti",
      "noonoxoo3esowobeihinoo, heesowobeihinoo",
      "hisei hoowuui3eih, neihoowbiixoo3e3en",
      "beenhehe' hii3eti', hisei hookeciihit",
      "heesowobeihinoo, teneeneihinoo",
      "hoowhenee3neehii3eti, hisei hoowuui3eih",
      "teneeneihinoo, heenetiit hoowi3eti",
      "hisei hoowuui3eih, neihoowbiixoo3e3en",
      "heesowobeihinoo, hisei hoowuui3eih",
      "beenhehe' hii3eti', heenetiit hoowi3eti",
      "heesowobeihinoo, neihoowbiixoo3e3en",
      "noonoxoo3esowobeihinoo, hisei hoowuui3eih",
      "noonoxoo3esowobeihinoo, teneeneihinoo",
      "neihoowonobeihi, teneeneihinoo",
      "henee3neeteneeneihinoo, hisei hookeciihit",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "heetce'noohobe3en",
      "beneetce'eenetinoo",
      "ana heetce'noohobe3en",
      "ana marie heetce'noohobe3en",
      "ana beneetce'eenetinoo",
      "ana marie beneetce'eenetinoo",
      "beneetce'eenetinoo",
      "alpha-beta heetce'noohobe3en",
      "henee3neehii3eti', heetce'noohobe3en",
      "marko heetce'noohobe3en",
      "marko beneetce'eenetinoo",
      "neihoowoe'in, noh heetce'noohobe3en",
      "heetce'noohobeen, heetce'noohobe3en",
      "hisei beneetce'eenetinoo",
      "hisei beneetce'eenetinoo",
      "henee3neehii3eti', heetce'noohobe3en",
      "hoonobeihinoo, heetce'noohobe3en",
      "josé heetce'noohobe3en",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "neihoowheetce'noohobe3en",
      "neihoowheetce'noohobe3en",
      "neihoowbeneetce'eeneti",
      "neihoowhenee3neebeneeteeneti",
      "neihoowbeneetce'eeneti",
      "hisei  neihoowheetce'noohobe3en",
      "henee3neehii3eti', noh neihoowheetce'noohobe3en",
      "hisei neihoowbeneetce'eeneti",
      "hisei  neihoowbeneetce'eeneti",
      "henee3neehii3eti', noh neihoowheetce'noohobe3en",
      "teneeneihinoo, neihoowheetce'noohobe3en",
      "hisei neihoowheetce'noohobe3en",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana neihoowheetce'noohobe3en", ["Ana"]), "ana neihoowheetce'noohobe3en").toBe(true);
    expect(againDeclineForCounterpart("ana neihoowheetce'noohobe3en", ["Marko"]), "ana neihoowheetce'noohobe3en").toBe(false);
    expect(againDeclineForCounterpart("marko neihoowheetce'noohobe3en", ["Marko"]), "marko neihoowheetce'noohobe3en").toBe(true);
    expect(againDeclineForCounterpart("ana neihoowbeneetce'eeneti", ["Ana"]), "ana neihoowbeneetce'eeneti").toBe(true);
    expect(againDeclineForCounterpart("ana marie neihoowheetce'noohobe3en", ["Ana Marie"]), "ana marie neihoowheetce'noohobe3en").toBe(true);
    expect(againDeclineForCounterpart("ana marie neihoowbeneetce'eeneti", ["Ana Marie"]), "ana marie neihoowbeneetce'eeneti").toBe(true);
    expect(againDeclineForCounterpart("ana marie neihoowbeneetce'eeneti", ["Ana"]), "ana marie neihoowbeneetce'eeneti").toBe(false);
    expect(againDeclineForCounterpart("marko neihoowbeneetce'eeneti", ["Marko"]), "marko neihoowbeneetce'eeneti").toBe(true);
    expect(againDeclineForCounterpart("ana neihoowbeneetce'eeneti", ["Marko"]), "ana neihoowbeneetce'eeneti").toBe(false);
    expect(againDeclineForCounterpart("josé neihoowheetce'noohobe3en", ["José"]), "josé neihoowheetce'noohobe3en").toBe(true);
    expect(againDeclineForCounterpart("josé neihoowheetce'noohobe3en", ["Jos"]), "josé neihoowheetce'noohobe3en").toBe(false);
    expect(againDeclineForCounterpart("josé neihoowheetce'noohobe3en", ["José"]), "josé neihoowheetce'noohobe3en").toBe(true);
    expect(againDeclineForCounterpart("robin neihoowheetce'noohobe3en", ["Robin"]), "robin neihoowheetce'noohobe3en").toBe(true);
    expect(againDeclineForCounterpart("robin neihoowheetce'noohobe3en", ["Rob"]), "robin neihoowheetce'noohobe3en").toBe(false);
    expect(againDeclineForCounterpart("jon neihoowheetce'noohobe3en", ["Jo"]), "jon neihoowheetce'noohobe3en").toBe(false);
    expect(againDeclineForCounterpart("ana heetce'noohobe3en", ["Ana"]), "ana heetce'noohobe3en").toBe(false);
    expect(againDeclineForCounterpart("hinono'eitiit neihoowheetce'noohobe3en", ["Ana"]), "hinono'eitiit neihoowheetce'noohobe3en").toBe(false);
    expect(againDeclineForCounterpart("neinoo neihoowheetce'noohobe3en", ["Ana"]), "neinoo neihoowheetce'noohobe3en").toBe(false);
    expect(againDeclineForCounterpart("neihoowheetce'noohobe3en", ["Ana"]), "neihoowheetce'noohobe3en").toBe(true);
    expect(againDeclineForCounterpart("marko neihoowheetce'noohobe3en", ["Ana"]), "marko neihoowheetce'noohobe3en").toBe(false);
    expect(againDeclineForCounterpart("neihoowoe'in, ana heetce'noohobe3en", ["Ana"]), "neihoowoe'in, ana heetce'noohobe3en").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta neihoowheetce'noohobe3en", ["Alpha-Beta"]), "alpha-beta neihoowheetce'noohobe3en").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta neihoowheetce'noohobe3en", ["Beta"]), "alpha-beta neihoowheetce'noohobe3en").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta neihoowheetce'noohobe3en", ["Alpha"]), "alpha-beta neihoowheetce'noohobe3en").toBe(false);
    expect(againDeclineForCounterpart("alpha-beta neihoowbeneetce'eeneti", ["Alpha-Beta"]), "alpha-beta neihoowbeneetce'eeneti").toBe(true);
    expect(againDeclineForCounterpart("alpha-beta neihoowbeneetce'eeneti", ["Beta"]), "alpha-beta neihoowbeneetce'eeneti").toBe(false);
    expect(againDeclineForCounterpart("ana  neihoowheetce'noohobe3en", ["Ana"]), "ana  neihoowheetce'noohobe3en").toBe(true);
    expect(againDeclineForCounterpart("neinoo neihoowbeneetce'eeneti", ["Ana"]), "neinoo neihoowbeneetce'eeneti").toBe(false);
    expect(againDeclineForCounterpart("ana neihoowheetce'noohobe3en", ["Ana", "Marko"]), "ana neihoowheetce'noohobe3en").toBe(true);
    expect(againDeclineForCounterpart("ana marie neihoowheetce'noohobe3en", ["Ana"]), "ana marie neihoowheetce'noohobe3en").toBe(false);
    expect(againDeclineForCounterpart("neisonoo neihoowheetce'noohobe3en", ["Marko"]), "neisonoo neihoowheetce'noohobe3en").toBe(false);
    expect(againDeclineForCounterpart("josé neihoowbeneetce'eeneti", ["José"]), "josé neihoowbeneetce'eeneti").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["heetce'noohobeen", "neutral", false],
      ["heetce'noohobeen", "neutral", false],
      ["hohou, heetce'noohobeen", "neutral", false],
      ["heetce'noohobeen, henee3neehii3eti'", "positive", false],
      ["neihoowoe'in, heetce'noohobe3en", "neutral", false],
      ["neihoowoe'in ana heetce'noohobe3en", "neutral", false],
      ["neihoowoe'in, ana heetce'noohobe3en", "neutral", false],
      ["heetce'noohobe3en, noh neihoowoe'in", "neutral", false],
      ["neihoowoe'in, noh heetce'noohobe3en", "neutral", true],
      ["neihoowoe'in, noh ana heetce'noohobe3en", "neutral", true],
      ["hinono'eitiit hii3eti'", "neutral", false],
      ["hinono'eitiit henee3neehii3eti'", "neutral", false],
      ["hinono'eitiit hoowi3eti", "neutral", false],
      ["hinono'eitiit henee3neehii3eti'", "neutral", false],
      ["co'coo hii3eti'", "neutral", false],
      ["co'coo hoowi3eti", "neutral", false],
      ["hiisiis henee3neehii3eiht", "neutral", false],
      ["hiisiis hoowuui3eih", "neutral", false],
      ["cee'ese'einoo' hii3eti'", "neutral", false],
      ["hiisiis hoowuui3eih", "neutral", false],
      ["ho'oowu' hii3eti'", "neutral", false],
      ["hisei co'coo ho'oowu' hii3eti'", "neutral", false],
      ["hisei co'coo ho'oowu' hoowi3eti", "neutral", false],
      ["cee'ese'einoo' hoowi3eti", "neutral", false],
      ["co'coo hii3eti'", "neutral", false],
      ["hinono'eitiit hii3eti'", "neutral", false],
      ["cee'ese'einoo' hii3eti'", "neutral", false],
      ["co'coo hoowi3eti", "neutral", false],
      ["cee'ese'einoo' hoowi3eti", "neutral", false],
      ["hiisiis hoowuui3eih", "neutral", false],
      ["hinono'eitiit heetce'noohobe3en", "neutral", false],
      ["cee'ese'einoo' beneetce'eenetinoo", "neutral", false],
      ["neinoo heetce'noohobe3en", "neutral", false],
      ["neisonoo heetce'noohobe3en", "neutral", false],
      ["neinoo neihoowheetce'noohobe3en", "neutral", false],
      ["neinoo neihoowbeneetce'eeneti", "neutral", false],
      ["neihoowteneeneihi", "neutral", false],
      ["hoowokeciihi", "neutral", false],
      ["nii'ooke'", "neutral", false],
      ["nii'ooke' ho'oowu'", "neutral", false],
      ["heebe", "neutral", false],
      ["niini'iini", "neutral", false],
      ["heetce'noohobeen", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
