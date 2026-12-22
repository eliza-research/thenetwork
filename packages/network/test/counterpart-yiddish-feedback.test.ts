import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Yiddish counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "די באַגעגעניש איז געווען ווונדערבאַר",
      "די באַגעגעניש איז געווען פֿאַנטאַסטיש",
      "דער אָוונט איז געווען ווונדערבאַר",
      "דער שמועס איז געווען זייער גוט",
      "איך האָב הנאה געהאַט", "איך האָב אַ סך הנאה געהאַט",
      "עס האָט מיר זייער געפֿאַלן",
      "מיר האָבן זיך גלייך פֿאַרשטאַנען",
      "מיר האָבן אַ סך געמיינזאַמס",
      "עס איז גרינג געווען צו שמועסן מיט דיר",
      "גרינג צו רעדן מיט דיר",
      "מיר האָבן זיך זייער גוט אונטערגעהאַלטן",
      "ס'איז געווען זייער פֿריילעך",
      "איך האָב זיך באַקוועם געפֿילט מיט דיר",
      "עס איז גוט געגאַנגען", "ס'איז גוט געגאַנגען",
      "דו ביסט זייער ליב", "דו ביסט זייער פֿריינטלעך",
      "די באַגעגעניש איז געווען זייער גוט",
      "דער שמועס איז געווען ווונדערבאַר",
      "איך האָב זיך זייער גוט געפֿילט",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "מיר האָבן גאָרנישט געמיינזאַם",
      "מיר האָבן קיין געמיינזאַמס נישט",
      "מיר האָבן ווייניק געמיינזאַמס",
      "מיר האָבן נישט קיין סך געמיינזאַמס",
      "עס איז נישט געווען קיין כעמיע", "קיין כעמיע נישט",
      "איך האָב קיין כעמיע נישט געפֿילט",
      "מיר האָבן זיך נישט פֿאַרשטאַנען",
      "דו ביסט נישט מײַן טיפּ",
      "איך האָב קיין הנאה נישט געהאַט",
      "עס האָט מיר נישט געפֿאַלן",
      "דער שמועס איז נישט געגאַנגען",
      "דו ביסט געווען גראָב", "דו ביסט געווען אומפֿריינטלעך",
      "די באַגעגעניש איז נישט געווען גוט",
      "דער שמועס איז נישט געווען גוט",
      "די באַגעגעניש איז נישט געווען ווונדערבאַר",
      "איך האָב זיך נישט באַקוועם געפֿילט",
      "איך האָב זיך אומבאַקוועם געפֿילט",
      "איך האָב זיך נישט גוט געפֿילט מיט דיר",
      "די באַגעגעניש איז געווען שרעקלעך",
      "דער אָוונט איז געווען שרעקלעך",
      "די באַגעגעניש איז געווען לאַנגווייליק",
      "דער שמועס איז געווען לאַנגווייליק",
      "די אַטמאָספֿער איז געווען אומבאַקוועם",
      "די שטימונג איז געווען מאָדנע",
      "די באַגעגעניש איז געווען מיטלמעסיק",
      "דער שמועס איז געווען מיטלמעסיק",
      "עס איז נישט גוט געגאַנגען", "ס'איז נישט גוט געגאַנגען",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "איך וויל דיך ווידער טרעפֿן",
      "איך וויל דיך נאָך אַ מאָל זען",
      "איך וואָלט דיך גערן ווידער געטראָפֿן",
      "לאָמיר זיך ווידער טרעפֿן",
      "איך האָף מיר וועלן זיך ווידער טרעפֿן",
      "איך וויל ana ווידער טרעפֿן",
      "איך וויל ana נאָך אַ מאָל זען",
      "איך וויל ana marie ווידער טרעפֿן",
      "איך וויל ana marie נאָך אַ מאָל זען",
      "איך וויל זיך ווידער טרעפֿן מיט ana",
      "איך וויל alpha-beta ווידער טרעפֿן",
      "די באַגעגעניש איז געווען ווונדערבאַר, איך וויל דיך ווידער טרעפֿן",
      "איך וויל marko ווידער טרעפֿן",
      "איך וויל זיך ווידער טרעפֿן מיט marko",
      "איך בין נישט זיכער, אָבער איך וויל דיך ווידער טרעפֿן",
      "אַ גרויסן דאַנק, איך וויל דיך ווידער טרעפֿן",
      "איך וויל ana ווידער טרעפֿן מאָרגן",
      "איך וויל ווידער שמועסן מיט דיר",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "איך וויל דיך נישט ווידער טרעפֿן",
      "איך וויל דיך נישט נאָך אַ מאָל זען",
      "איך וויל זיך נישט ווידער טרעפֿן מיט דיר",
      "איך האָב קיין אינטערעס נישט זיך ווידער צו טרעפֿן",
      "איין מאָל איז גענוג",
      "איך דאַרף נישט קיין צווייטע באַגעגעניש",
      "איך וויל דיך נישט  ווידער טרעפֿן",
      "עס איז גוט געגאַנגען, אָבער איך וויל דיך נישט ווידער טרעפֿן",
      "איך וויל דיך נישט ווידער טרעפֿן מאָרגן",
      "איך האָב קיין אינטערעס  נישט זיך ווידער צו טרעפֿן",
      "די באַגעגעניש איז געווען ווונדערבאַר, אָבער איך וויל דיך נישט ווידער טרעפֿן",
      "מיר האָבן גאָרנישט געמיינזאַם, איך וויל דיך נישט ווידער טרעפֿן",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("איך וויל ana נישט ווידער טרעפֿן", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("איך וויל ana נישט ווידער טרעפֿן", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("איך וויל marko נישט ווידער טרעפֿן", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("איך וויל ana נישט נאָך אַ מאָל זען", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("איך וויל ana marie נישט ווידער טרעפֿן", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("איך וויל ana marie נישט נאָך אַ מאָל זען", ["Ana Marie"])).toBe(true);
    expect(againDeclineForCounterpart("איך וויל ana marie נישט ווידער טרעפֿן", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("איך וויל זיך נישט ווידער טרעפֿן מיט ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("איך וויל זיך נישט ווידער טרעפֿן מיט ana", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("איך וויל josé נישט ווידער טרעפֿן", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("איך וויל josé נישט ווידער טרעפֿן", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("איך וויל josé נישט ווידער טרעפֿן", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("איך וויל robin נישט ווידער טרעפֿן", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("איך וויל robin נישט ווידער טרעפֿן", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("איך וויל jon נישט ווידער טרעפֿן", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("איך וויל ana ווידער טרעפֿן", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("איך וויל דעם פֿילם נאָך אַ מאָל זען", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("איך וויל מײַן ברודער נישט ווידער טרעפֿן", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("איך וויל דיך נישט ווידער טרעפֿן", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("איך וויל marko נישט ווידער טרעפֿן", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("איך בין נישט זיכער, איך וויל ana ווידער טרעפֿן", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("איך וויל alpha-beta נישט ווידער טרעפֿן", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("איך וויל alpha-beta נישט ווידער טרעפֿן", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("איך וויל alpha-beta נישט ווידער טרעפֿן", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("איך וויל זיך נישט ווידער טרעפֿן מיט alpha-beta", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("איך וויל זיך נישט ווידער טרעפֿן מיט alpha-beta", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("איך וויל ana  נישט ווידער טרעפֿן", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("איך וויל מײַן שוועסטער נישט נאָך אַ מאָל זען", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("איך וויל ana נישט ווידער טרעפֿן", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("איך וויל ana marie נישט נאָך אַ מאָל זען", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("איך וויל מײַן ברודער נישט ווידער טרעפֿן", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("איך וויל ana נישט ווידער טרעפֿן מאָרגן", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["אַ דאַנק", "neutral", false],
      ["אַ גרויסן דאַנק", "neutral", false],
      ["אַ דאַנק נאָך אַ מאָל", "neutral", false],
      ["אַ גרויסן דאַנק נאָך אַ מאָל", "neutral", false],
      ["איך בין נישט זיכער, איך וויל דיך ווידער טרעפֿן", "neutral", false],
      ["אפֿשר וועלן מיר זיך ווידער טרעפֿן", "neutral", false],
      ["איך בין נישט זיכער, איך וויל ana ווידער טרעפֿן", "neutral", false],
      ["איך וויל דיך ווידער טרעפֿן, אָבער איך בין נישט זיכער", "neutral", false],
      ["איך בין נישט זיכער, אָבער איך וויל דיך ווידער טרעפֿן", "neutral", true],
      ["איך בין נישט זיכער, אָבער איך וויל ana ווידער טרעפֿן", "neutral", true],
      ["דער פֿילם איז געווען ווונדערבאַר", "neutral", false],
      ["דער פֿילם איז געווען שרעקלעך", "neutral", false],
      ["דער פֿילם איז געווען לאַנגווייליק", "neutral", false],
      ["די קאַווע איז געווען גוט", "neutral", false],
      ["די קאַווע איז געווען שלעכט", "neutral", false],
      ["דאָס עסן איז געווען גוט", "neutral", false],
      ["דאָס עסן איז געווען שלעכט", "neutral", false],
      ["די מוזיק איז געווען ווונדערבאַר", "neutral", false],
      ["דאָס וועטער איז געווען שלעכט", "neutral", false],
      ["דער אָרט איז שיין", "neutral", false],
      ["דאָס פּערסאָנאַל איז פֿריינטלעך", "neutral", false],
      ["דאָס פּערסאָנאַל איז גראָב", "neutral", false],
      ["דער שטול איז אומבאַקוועם", "neutral", false],
      ["די מוזיק איז געווען שרעקלעך", "neutral", false],
      ["איך האָב ליב די קאַווע", "neutral", false],
      ["איך האָב נישט ליב די קאַווע", "neutral", false],
      ["איך האָב ליב דעם פֿילם", "neutral", false],
      ["איך האָב ליב די מוזיק", "neutral", false],
      ["איך האָב נישט ליב דעם פֿילם", "neutral", false],
      ["איך וויל דעם פֿילם נאָך אַ מאָל זען", "neutral", false],
      ["איך וויל נישט הערן די מוזיק נאָך אַ מאָל", "neutral", false],
      ["איך וויל מײַן ברודער ווידער טרעפֿן", "neutral", false],
      ["איך וויל מײַן שוועסטער נאָך אַ מאָל זען", "neutral", false],
      ["איך וויל מײַן ברודער נישט ווידער טרעפֿן", "neutral", false],
      ["איך וויל מײַן שוועסטער נישט נאָך אַ מאָל זען", "neutral", false],
      ["די באַגעגעניש איז נישט געווען לאַנגווייליק", "neutral", false],
      ["דער שמועס איז נישט געווען לאַנגווייליק", "neutral", false],
      ["דו ביסט נישט געווען גראָב", "neutral", false],
      ["די שטימונג איז נישט געווען מאָדנע", "neutral", false],
      ["די באַגעגעניש איז נישט געווען שרעקלעך", "neutral", false],
      ["איך האָב זיך נישט אומבאַקוועם געפֿילט", "neutral", false],
      ["איך בין מיד", "neutral", false],
      ["איך בין הונגעריק", "neutral", false],
      ["איך אַרבעט מאָרגן", "neutral", false],
      ["מיר וועלן זיך זען מאָרגן", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
