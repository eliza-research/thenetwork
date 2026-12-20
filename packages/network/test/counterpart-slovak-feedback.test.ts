import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Slovak counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "veľmi sa mi páčil", "veľmi sa mi páčila",
      "stretnutie bolo super", "rozhovor bol zaujímavý",
      "bolo to veľmi príjemné", "je veľmi milý",
      "medzi nami bola chémia", "dobre sa s ňou rozprávalo",
      "veľa sme sa smiali", "dobre sme sa bavili",
      "máme veľa spoločného", "je veľmi milá",
      "je veľmi zaujímavá", "rád som ťa spoznal",
      "všetko išlo skvele", "bolo nám dobre",
      "bolo to zábavné", "večer bol úžasný",
      "je veľmi sympatická", "boli veľmi milí",
      "rozhovory boli zaujímavé", "stretnutie bolo príjemné",
      "veľmi som si to užil", "páčil sa mi",
      "je veľmi vtipný", "je veľmi zábavný",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nebola žiadna chémia", "žiadna chémia",
      "nemáme nič spoločné", "nemáme veľa spoločného",
      "nie je môj typ", "nie je pre mňa",
      "nepáčil sa mi", "nepáčila sa mi",
      "neužil som si to", "stretnutie bolo nudné",
      "rozhovor bol nudný", "je veľmi nudný",
      "bolo mi nepríjemne", "bolo to nepríjemné",
      "bol neslušný", "bola neslušná",
      "bol chladný", "stretnutie bolo hrozné",
      "bolo to hrozné", "je veľmi divný",
      "divná atmosféra", "nebolo to nič výnimočné",
      "išlo to veľmi zle", "nebolo to zábavné",
      "nepríjemná skúsenosť", "bolo to nudné",
      "nesadli sme si", "je veľmi divná",
      "nebolo to príjemné", "chémia nebola",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "rád by som sa znova stretol", "rada by som sa znova stretla",
      "rád by som ho znova videl", "stretnime sa znova",
      "dúfam, že sa znova stretneme",
      "chcem sa znova stretnúť",
      "rád by som sa znova stretol s Annou",
      "rada by som sa znova stretla s Jánom",
      "želám si, aby sme sa znova stretli",
      "rád by som to zopakoval",
      "stretnutie bolo super, rád by som sa znova stretol",
      "rád by som sa ešte raz stretol",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "nechcem sa znova stretnúť", "nechcem ho už vidieť",
      "nechcem ju už vidieť",
      "nechcem ďalšie stretnutie",
      "raz stačilo", "nemá zmysel, aby sme sa znova stretli",
      "nechcem sa už stretnúť",
      "nechcem  sa  znova  stretnúť",
      "nechcel by som sa znova stretnúť",
      "nechcela by som sa už stretnúť",
      "už sa nechcem stretnúť",
      "nechcem to opakovať",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("nechcem sa znova stretnúť s Annou", ["Anna"])).toBe(true);
    expect(againDeclineForCounterpart("nechcem sa znova stretnúť s Annou", ["Ján"])).toBe(false);
    expect(againDeclineForCounterpart("nechcem sa znova stretnúť s Jánom", ["Ján"])).toBe(true);
    expect(againDeclineForCounterpart("s Annou sa už nechcem stretnúť", ["Anna"])).toBe(true);
    expect(againDeclineForCounterpart("nechcem sa s Annou znova stretnúť", ["Anna"])).toBe(true);
    expect(againDeclineForCounterpart("nechcem sa znova stretnúť s Máriou", ["Mária"])).toBe(true);
    expect(againDeclineForCounterpart("nechcem už vidieť Máriu", ["Mária"])).toBe(true);
    expect(againDeclineForCounterpart("nechcem už vidieť Annu", ["Anna"])).toBe(true);
    expect(againDeclineForCounterpart("nechcem Annu už vidieť", ["Anna"])).toBe(true);
    expect(againDeclineForCounterpart("nechcem už vidieť Annu", ["Ján"])).toBe(false);
    expect(againDeclineForCounterpart("nechcel by som sa znova stretnúť s Annou", ["Anna"])).toBe(true);
    expect(againDeclineForCounterpart("nechcem už vidieť Jána", ["Ján"])).toBe(true);
    expect(againDeclineForCounterpart("nechcem sa znova stretnúť s Markom", ["Marek"])).toBe(true);
    expect(againDeclineForCounterpart("nechcem znova vidieť Petra", ["Peter"])).toBe(true);
    expect(againDeclineForCounterpart("nechcem sa znova stretnúť so Zuzanou", ["Zuzana"])).toBe(true);
    expect(againDeclineForCounterpart("rád by som sa znova stretol s Annou", ["Anna"])).toBe(false);
    expect(againDeclineForCounterpart("nechcem si ešte raz pozrieť film", ["Anna"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["ešte raz ďakujem", "neutral", false],
      ["ďakujem ešte raz", "neutral", false],
      ["veľmi pekne ďakujem", "neutral", false],
      ["ďakujem", "neutral", false],
      ["nie som si istý, či by som sa rád znova stretol", "neutral", false],
      ["neviem, či sa chcem znova stretnúť", "neutral", false],
      ["nie som si istá, či by som sa rada znova stretla", "neutral", false],
      ["neviem, či sa chcem ešte raz stretnúť", "neutral", false],
      ["možno by som sa znova stretol", "neutral", false],
      ["neviem, či to chcem opakovať", "neutral", false],
      ["Veľmi sa mi páčilo jedlo.", "neutral", false],
      ["Velmi sa mi pacilo jedlo.", "neutral", false],
      ["film sa mi páčil", "neutral", false],
      ["nebolo to nudné", "neutral", false],
      ["rozhovor nebol nudný", "neutral", false],
      ["nebol neslušný", "neutral", false],
      ["nebolo mi nepríjemne", "neutral", false],
      ["nebolo to nepríjemné", "neutral", false],
      ["film bol nudný", "neutral", false],
      ["jedlo bolo výborné", "neutral", false],
      ["počasie bolo pekné", "neutral", false],
      ["čašník bol neslušný", "neutral", false],
      ["rád by som si ešte raz pozrel film", "neutral", false],
      ["nechcem si ešte raz pozrieť film", "neutral", false],
      ["som unavený", "neutral", false],
      ["ešte jednu kávu, prosím", "neutral", false],
      ["príde zajtra", "neutral", false],
      ["neviem", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["večera bola super", "neutral", false],
      ["stretnutie zajtra o siedmej", "neutral", false],
      ["film bol zaujímavý", "neutral", false],
      ["film bol zabavny", "neutral", false],
      ["zabavna hudba", "neutral", false],
      ["stolička bola nepríjemná", "neutral", false],
      ["it was great, ďakujem", "positive", false],
      ["jedlo sa mi nepáčilo", "neutral", false],
      ["nie je divný", "neutral", false],
      ["rada by som si ešte raz pozrela film", "neutral", false],
      ["veľmi sa mi páčila káva", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
