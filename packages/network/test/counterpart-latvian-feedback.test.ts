import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Latvian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "viņa man ļoti patika", "tikšanās bija lieliska",
      "tikšanās bija ļoti jauka", "saruna bija interesanta",
      "bija ļoti jauki", "viņš ļoti jauks",
      "starp mums bija ķīmija", "viegli ar viņu runāt",
      "daudz smējāmies", "lieliski pavadījām laiku",
      "mums ir daudz kopīga", "viņa ļoti draudzīga",
      "viņš interesants", "bija jauki iepazīties",
      "viss noritēja ļoti labi", "jauki pavadījām laiku",
      "bija jautri", "vakars bija lielisks",
      "viņa ļoti mīļa", "viņi ļoti jauki",
      "sarunas bija interesantas", "tikšanās bija jauka",
      "ļoti izbaudīju", "viņš man ļoti patika",
      "viņa ļoti jautra",
      "viņa bija ļoti jauka", "viņš bija jauks",
      "viņi bija ļoti jauki", "viņa bija draudzīga",
      "viņš bija interesants", "viņi bija jautri",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nebija ķīmijas", "nekādas ķīmijas",
      "mums nav nekā kopīga", "mums nav daudz kopīga",
      "viņa nav mans tips", "viņš nav mans tips",
      "viņa man nepatika", "man nepatika",
      "es neizbaudīju", "tikšanās bija garlaicīga",
      "saruna bija garlaicīga", "viņš bija ļoti garlaicīgs",
      "jutos neērti", "bija neērti",
      "viņš bija rupjš", "uzvedās rupji",
      "viņa bija auksta", "tikšanās bija briesmīga",
      "bija briesmīgi", "viņa dīvaina",
      "dīvaina atmosfēra", "nekas īpašs",
      "noritēja ļoti slikti", "nebija jautri",
      "nepatīkama pieredze", "bija garlaicīgi",
      "viņš man nepatika", "viņš dīvains",
      "viņa bija garlaicīga", "viņš bija auksts",
      "viņš bija dīvains", "viņa bija dīvaina",
      "viņš man ļoti nepatika",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "vēlētos atkal satikties", "gribu viņu atkal satikt",
      "gribu viņus atkal satikt", "satiksimies atkal",
      "ceru, ka atkal satiksimies",
      "ceru atkal satikties",
      "gribu atkal satikt Annu",
      "gribu atkal satikties ar Annu",
      "gribu atkal satikties",
      "gribu to atkārtot",
      "tikšanās bija lieliska, gribu atkal satikties",
      "vēlētos vēlreiz satikties",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "negribu atkal satikties", "negribu viņu vairs redzēt",
      "negribu viņas vairs redzēt",
      "negribu citu tikšanos",
      "vienas reizes pietiek", "nav jēgas atkal satikties",
      "negribu viņus vairs redzēt",
      "negribu  atkal  satikties",
      "vairs negribu satikties",
      "nevēlētos atkal satikties",
      "nevēlētos vēlreiz satikties",
      "negribu to atkārtot",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("negribu atkal satikt Annu", ["Anna"])).toBe(true);
    expect(againDeclineForCounterpart("negribu atkal satikt Annu", ["Jānis"])).toBe(false);
    expect(againDeclineForCounterpart("negribu atkal satikt Jāni", ["Jānis"])).toBe(true);
    expect(againDeclineForCounterpart("negribu vairs satikties ar Annu", ["Anna"])).toBe(true);
    expect(againDeclineForCounterpart("negribu atkal satikties ar Mariju", ["Marija"])).toBe(true);
    expect(againDeclineForCounterpart("negribu atkal satikt Renée", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("negribu vēlreiz satikties ar Annu", ["Anna"])).toBe(true);
    expect(againDeclineForCounterpart("negribu vēlreiz satikties ar Annu", ["Juris"])).toBe(false);
    expect(againDeclineForCounterpart("nevēlētos atkal satikties ar Annu", ["Anna"])).toBe(true);
    expect(againDeclineForCounterpart("negribu atkal satikt Ilzi", ["Ilze"])).toBe(true);
    expect(againDeclineForCounterpart("negribu atkal satikt Ilzi", ["Juris"])).toBe(false);
    expect(againDeclineForCounterpart("negribu atkal satikt Lieni", ["Liene"])).toBe(true);
    expect(againDeclineForCounterpart("negribu atkal satikt Daci", ["Dace"])).toBe(true);
    expect(againDeclineForCounterpart("negribu atkal satikt Markusu", ["Markus"])).toBe(true);
    expect(againDeclineForCounterpart("negribu atkal satikt Markusu", ["Juris"])).toBe(false);
    expect(againDeclineForCounterpart("negribu atkal satikties ar Markusu", ["Markus"])).toBe(true);
    expect(againDeclineForCounterpart("negribu atkal satikt Ingusu", ["Ingus"])).toBe(true);
    expect(againDeclineForCounterpart("negribu atkal satikt Annu", ["Ann"])).toBe(false);
    expect(againDeclineForCounterpart("gribu atkal satikt Annu", ["Anna"])).toBe(false);
    expect(againDeclineForCounterpart("negribu atkal redzēt filmu", ["Anna"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["vēlreiz paldies", "neutral", false],
      ["paldies vēlreiz", "neutral", false],
      ["liels paldies", "neutral", false],
      ["paldies", "neutral", false],
      ["neesmu droša, vai gribu atkal satikties", "neutral", false],
      ["nezinu, vai gribu viņu atkal satikt", "neutral", false],
      ["nezinu, vai vēlētos atkal satikties", "neutral", false],
      ["neesmu drošs, vai gribu atkal satikties", "neutral", false],
      ["neesmu drošs, vai vēlētos vēlreiz satikties", "neutral", false],
      ["nezinu, vai gribu to atkārtot", "neutral", false],
      ["Man ļoti patika ēdiens.", "neutral", false],
      ["Man loti patika ediens.", "neutral", false],
      ["man patika filma", "neutral", false],
      ["nebija garlaicīgi", "neutral", false],
      ["saruna nebija garlaicīga", "neutral", false],
      ["viņš nebija rupjš", "neutral", false],
      ["nejutos neērti", "neutral", false],
      ["nebija neērti", "neutral", false],
      ["filma bija garlaicīga", "neutral", false],
      ["ēdiens bija lielisks", "neutral", false],
      ["laiks bija labs", "neutral", false],
      ["viesmīlis bija rupjš", "neutral", false],
      ["gribu atkal noskatīties filmu", "neutral", false],
      ["negribu atkal noskatīties filmu", "neutral", false],
      ["esmu nogurusi", "neutral", false],
      ["vēl vienu kafiju, lūdzu", "neutral", false],
      ["viņš ierodas rīt", "neutral", false],
      ["nezinu", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["vakariņas bija lieliskas", "neutral", false],
      ["tikšanās rīt septiņos", "neutral", false],
      ["filma bija interesanta", "neutral", false],
      ["krēsls bija neērts", "neutral", false],
      ["it was great, paldies", "positive", false],
      ["man nepatika ēdiens", "neutral", false],
      ["viņa nav dīvaina", "neutral", false],
      ["gribu atkal redzēt filmu", "neutral", false],
      ["negribu atkal redzēt filmu", "neutral", false],
      ["man nepatika kafija", "neutral", false],
      ["man nepatika mūzika", "neutral", false],
      ["man nepatika muzika", "neutral", false],
      ["man nepatika vieta", "neutral", false],
      ["man nepatika vakariņas", "neutral", false],
      ["man nepatika filma", "neutral", false],
      ["man ļoti nepatika kafija", "neutral", false],
      ["man ļoti nepatika mūzika", "neutral", false],
      ["man patika kafija", "neutral", false],
      ["man patika mūzika", "neutral", false],
      ["man patika vieta", "neutral", false],
      ["man ļoti patika kafija", "neutral", false],
      ["viņš nebija jauks", "neutral", false],
      ["viņa nebija jauka", "neutral", false],
      ["viesmīlis bija jauks", "neutral", false],
      ["filma bija jauka", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
