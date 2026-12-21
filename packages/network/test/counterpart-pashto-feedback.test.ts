import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Pashto counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "ډېر ښه و", "ډېر مې خوښ شو",
      "ډېر خوندور و", "له تا سره په پېژندګلوۍ خوښ شوم",
      "خبرې اسانه وې", "خبرې ډېرې ښې وې",
      "ښه سره جوړ شوو", "ډېر ګډ شیان لرو",
      "موږ ډېر وخندل", "هغه ډېر مهربان دی",
      "هغه ډېر په زړه پورې دی", "ځان مې آرام احساس کړ",
      "وخت ژر تېر شو", "ډېر ښه احساس و",
      "ملاقات ډېر ښه و", "خبرې په زړه پورې وې",
      "خبرې ښې روانې وې", "یو بل ته مناسب یو",
      "ګډې علاقې لرو", "له هغه سره په پېژندګلوۍ خوښ شوم",
      "ځان مې ډېر ښه احساس کړ", "ستا په پېژندګلوۍ خوښ یم",
      "هغه ډېر ښه انسان دی", "عالي و",
      "ښه وخت مو تېر کړ",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "هېڅ سره جوړ نه شوو", "موږ یو بل ونه پوهېدو",
      "کیمیا نشته", "زموږ ترمنځ کیمیا نشته",
      "هېڅ ګډ شیان نه لرو", "ګډې علاقې نه لرو",
      "خبرې ښې نه وې", "هغه زما ذوق نه دی",
      "زما ذوق نه دی", "زما سټایل نه دی",
      "هېڅ مې خوښ نه شو", "هېڅ خوند مې ونه اخیست",
      "خبرې ستړې کوونکې وې", "ملاقات ستړی کوونکی و",
      "ستړی کوونکی و", "ځان مې نارامه احساس کړ",
      "فضا عجیبه وه", "حالت عجیب و",
      "هغه مؤدب نه و", "هغه بې ادبه و",
      "هغه ډېر بې ادبه و", "ملاقات ډېر بد و",
      "منځنی و", "د خبرو هېڅ شی نه و",
      "خبرې ښې روانې نه وې", "ځان مې کړکېچن احساس کړ",
      "زما خوښ نه شو", "ملاقات ښه نه و",
      "له هغه سره خبرې سختې وې", "خبرې ډېرې ستړې کوونکې وې",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "بیا لیدل غواړم", "په خوښۍ سره بیا لیدل غواړم",
      "بیا خبرې کول غواړم", "له هغه سره بیا لیدل غواړم",
      "له ana سره بیا لیدل غواړم", "له ana maria سره بیا لیدل غواړم",
      "په رښتیا بیا لیدل غواړم", "بیا یې لیدل غواړم",
      "راځه بیا وګورو", "بل ځل په خوښۍ سره لیدل غواړم",
      "له تا سره بیا لیدل غواړم", "له ana سره بیا خبرې کول غواړم",
      "بیا ملاقات غواړم", "بیا هم لیدل غواړم",
      "له آغلې ana سره بیا لیدل غواړم", "بیا له ښاغلي ana سره لیدل غواړم",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "بیا لیدل نه غواړم", "نور لیدل نه غواړم",
      "بیا خبرې کول نه غواړم", "بیا یې لیدل نه غواړم",
      "له تا سره بیا لیدل نه غواړم", "یو ځل بس دی",
      "زما لپاره یو ځل بس دی", "د بیا ملاقات پلان نه لرم",
      "له هغه سره بیا لیدل نه غواړم", "بیا  لیدل نه غواړم",
      "نور خبرې کول نه غواړم", "له هغه سره بیا خبرې کول نه غواړم",
      "هغه بیا لیدل نه غواړم", "فکر نه کوم چې بیا وګورو",
      "دویم ملاقات نه غواړم", "بیا ملاقات نه غواړم", "بیا لیدل  نه غواړم",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("له ana سره بیا لیدل نه غواړم", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("له ana سره بیا لیدل نه غواړم", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("له marko سره بیا لیدل نه غواړم", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("بیا له ana سره لیدل نه غواړم", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("له ana سره بیا خبرې کول نه غواړم", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("له ana maria سره بیا لیدل نه غواړم", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("له ana maria سره بیا لیدل نه غواړم", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("له ana maria سره نور لیدل نه غواړم", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("له josé سره بیا لیدل نه غواړم", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("له josé سره بیا لیدل نه غواړم", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("له josé سره بیا لیدل نه غواړم", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("له robin سره بیا لیدل نه غواړم", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("له robin سره بیا لیدل نه غواړم", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("له jon سره بیا لیدل نه غواړم", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("له ana سره بیا لیدل غواړم", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("بیا فلم کتل غواړم", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("له ورور سره بیا لیدل نه غواړم", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("له تا سره بیا لیدل نه غواړم", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("له marko سره بیا لیدل نه غواړم", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("له minh سره بیا لیدل نه غواړم", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("له minh سره بیا خبرې کول نه غواړم", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("ښايي له ana سره بیا لیدل غواړم", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("له خور سره بیا لیدل نه غواړم", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("له ښاغلي ana سره بیا لیدل نه غواړم", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("بیا لیدل  نه غواړم", [])).toBe(true);
    expect(againDeclineForCounterpart("له ورور سره نور لیدل نه غواړم", ["Zorvi"])).toBe(false);
    expect(againDeclineForCounterpart("له خور سره نور خبرې کول نه غواړم", ["Zorvi"])).toBe(false);
    expect(againDeclineForCounterpart("نور له ورور سره لیدل نه غواړم", ["Zorvi"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["مننه", "neutral", false],
      ["ډېره مننه", "neutral", false],
      ["له تا ډېره مننه", "neutral", false],
      ["بیا مننه", "neutral", false],
      ["ښايي بیا لیدل غواړم", "neutral", false],
      ["ښايي بیا ملاقات غواړم", "neutral", false],
      ["ښايي په خوښۍ سره بیا لیدل غواړم", "neutral", false],
      ["ښايي له ana سره بیا لیدل غواړم", "neutral", false],
      ["ښايي له آغلې ana سره بیا لیدل غواړم", "neutral", false],
      ["ډاډه نه یم، له ښاغلي ana سره بیا لیدل غواړم", "neutral", false],
      ["له آغلې ana سره بیا لیدل غواړم، خو ډاډه نه یم", "neutral", false],
      ["ډاډه نه یم، بیا لیدل غواړم", "neutral", false],
      ["ډاډه نه یم بیا لیدل غواړم", "neutral", false],
      ["ډاډه نه یم، له ana سره بیا لیدل غواړم", "neutral", false],
      ["بیا لیدل غواړم، خو ډاډه نه یم", "neutral", false],
      ["ډاډه نه یم، بیا خبرې کول غواړم که نه", "neutral", false],
      ["ښايي راځه بیا وګورو", "neutral", false],
      ["ډاډه نه یم، خو بیا لیدل غواړم", "neutral", true],
      ["ډاډه نه یم، خو له ana سره بیا لیدل غواړم", "neutral", true],
      ["قهوه ډېره ښه وه", "neutral", false],
      ["خواړه ډېر ښه وو", "neutral", false],
      ["فلم ډېر ښه و", "neutral", false],
      ["فلم ستړی کوونکی و", "neutral", false],
      ["موسیقي ډېره ښه وه", "neutral", false],
      ["هوا ډېره ښه وه", "neutral", false],
      ["هوا ډېره بده وه", "neutral", false],
      ["خدمتګار ډېر مهربان و", "neutral", false],
      ["خدمتګار ډېر بې ادبه و", "neutral", false],
      ["کارکوونکي ډېر مهربان وو", "neutral", false],
      ["کارکوونکي ډېر بې ادبه وو", "neutral", false],
      ["رستورانت ډېر ښه و", "neutral", false],
      ["رستورانت ډېر بد و", "neutral", false],
      ["څوکۍ ډېره سخته وه", "neutral", false],
      ["قهوه خوښوم", "neutral", false],
      ["قهوه نه خوښوم", "neutral", false],
      ["موسیقي خوښوم", "neutral", false],
      ["د موسیقۍ اورېدل خوښوم", "neutral", false],
      ["د فلم کتل خوښوم", "neutral", false],
      ["بیا فلم کتل غواړم", "neutral", false],
      ["له ورور سره بیا لیدل نه غواړم", "neutral", false],
      ["له خور سره بیا لیدل نه غواړم", "neutral", false],
      ["له ورور سره نور لیدل نه غواړم", "neutral", false],
      ["خبرې ستړې کوونکې نه وې", "neutral", false],
      ["ځان مې نارامه احساس نه کړ", "neutral", false],
      ["هغه بې ادبه نه و", "neutral", false],
      ["حالت عجیب نه و", "neutral", false],
      ["ملاقات ډېر بد نه و", "neutral", false],
      ["ستړی یم", "neutral", false],
      ["وږی یم", "neutral", false],
      ["سبا کار لرم", "neutral", false],
      ["سبا به دې وګورم", "neutral", false],
      ["کور ته روان یم", "neutral", false],
      ["نن باران ورېږي", "neutral", false],
      ["سبا بیا کار لرم", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
