import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Persian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "خیلی خوش گذشت", "خوش گذشت",
      "ملاقات خیلی خوب بود", "صحبت خیلی خوب بود",
      "شب خیلی خوب بود", "ملاقات عالی بود",
      "از دیدنش لذت بردم", "بین ما خیلی هماهنگی هست",
      "بین ما چیزهای مشترک زیادی داریم", "صحبت کردن با او آسان بود",
      "خیلی خندیدیم", "او خیلی مهربان است",
      "او خیلی دوستانه است", "او خیلی خنده‌دار است",
      "همه چیز خوب بود", "وقت خوبی با هم داشتیم",
      "از او خوشم آمد", "از او خوشم می‌آید",
      "از دیدنش خوشحال شدم", "لذت بردم",
      "ملاقات خوب بود", "شب عالی بود",
      "او مهربان بود", "گفتگو خیلی خوب بود",
      "بین ما خیلی چیز مشترک هست",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "بین ما هیچ هماهنگی نیست", "بین ما هیچ ارتباطی شکل نگرفت",
      "چیز مشترکی نداریم", "هیچ چیز مشترکی نداریم",
      "او تیپ من نیست", "از دیدنش لذت نبردم",
      "از او خوشم نیامد", "از او خوشم نمی‌آید",
      "ملاقات خوب نبود", "صحبت خوب نبود",
      "ملاقات خسته‌کننده بود", "صحبت خسته‌کننده بود",
      "فضا عجیب بود", "احساس ناراحتی کردم",
      "معذب بودم", "او بی‌ادب بود",
      "او خیلی بی‌ادب بود", "او مهربان نیست",
      "ملاقات خیلی بد بود", "چیز خاصی نبود",
      "شب خوب نبود", "گفتگو خسته‌کننده بود",
      "او دوستانه نیست", "ملاقات خیلی خسته‌کننده بود",
      "صحبت خیلی خسته‌کننده بود", "فضا خیلی عجیب بود",
      "خیلی معذب بودم", "او سلیقه من نیست",
      "بین ما هیچ هماهنگی نیست، او تیپ من نیست",
      "احساس ناراحتی کردم، فضا عجیب بود",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "می‌خواهم دوباره او را ببینم", "دوست دارم دوباره او را ببینم",
      "می‌خواهم دوباره ببینمش", "بیا دوباره همدیگر را ببینیم",
      "می‌خواهم دوباره Ana را ببینم", "می‌خواهم Ana را دوباره ببینم",
      "می‌خواهم این کار را دوباره انجام دهم", "امیدوارم دوباره همدیگر را ببینیم",
      "ملاقات خیلی خوب بود، می‌خواهم دوباره او را ببینم",
      "می‌خواهم دوباره Marko را ببینم", "می‌خواهم دوباره Ana Maria را ببینم",
      "می‌خواهم او را ببینم", "می‌خواهم دوباره با او ملاقات کنم",
      "می‌خواهم با Ana ملاقات کنم", "دوست دارم با Ana ملاقات کنم",
      "می‌خواهم با Ana Maria ملاقات کنم", "می‌خواهم با او ملاقات کنم",
      "می‌خواهم دوباره با Ana ملاقات کنم",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "نمی‌خواهم دوباره او را ببینم", "نمی‌خواهم او را دوباره ببینم",
      "نمی‌خواهم دوباره ببینمش", "یک بار کافی است",
      "قصد ندارم دوباره او را ببینم", "نمی‌خواهم این کار را دوباره انجام دهم",
      "نمی‌خواهم  دوباره  او  را  ببینم", "دیگر نمی‌خواهم او را ببینم",
      "قصد ندارم او را دوباره ببینم.", "دوست ندارم دوباره او را ببینم",
      "نمی‌خواهم دوباره ملاقات کنیم", "یک بار کافی است.",
      "نمی‌خواهم او را ببینم", "نمی‌خواهم دوباره او را ببینم.",
      "نمی‌خواهم دوباره با او ملاقات کنم", "دیگر نمی‌خواهم او را دوباره ببینم",
      "نمی‌خواهم با او ملاقات کنم",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("نمی‌خواهم دوباره Ana را ببینم", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("نمی‌خواهم دوباره Ana را ببینم", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("نمی‌خواهم دوباره Marko را ببینم", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("نمی‌خواهم Ana را دوباره ببینم", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("نمی‌خواهم Ana را ببینم", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("نمی‌خواهم دوباره Ana Maria را ببینم", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("نمی‌خواهم دوباره Ana Maria را ببینم", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("نمی‌خواهم Ana Maria را دوباره ببینم", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("نمی‌خواهم دوباره José را ببینم", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("نمی‌خواهم دوباره José را ببینم", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("نمی‌خواهم دوباره José را ببینم", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("نمی‌خواهم دوباره Robin را ببینم", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("نمی‌خواهم دوباره Robin را ببینم", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("نمی‌خواهم دوباره Jon را ببینم", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("می‌خواهم دوباره Ana را ببینم", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("نمی‌خواهم فیلم را دوباره ببینم", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("نمی‌خواهم دوباره برادرم را ببینم", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("نمی‌خواهم دوباره او را ببینم", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("نمی‌خواهم دوباره Marko را ببینم", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("نمی‌خواهم دوباره Minh را ببینم", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("نمی‌خواهم Minh را دوباره ببینم", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("شاید می‌خواهم دوباره Ana را ببینم", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("نمی‌خواهم دوباره خواهرم را ببینم", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("نمی‌خواهم دوباره با Ana ملاقات کنم", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("نمی‌خواهم با Ana ملاقات کنم", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("نمی‌خواهم با Ana ملاقات کنم", ["Marko"])).toBe(false);
    expect(feedbackOf("نمی‌خواهم با Ana ملاقات کنم").again).toBe(false);
    expect(againDeclineForCounterpart("نمی‌خواهم با Ana Maria ملاقات کنم", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("نمی‌خواهم با Ana Maria ملاقات کنم", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("دوست ندارم با Ana ملاقات کنم", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("دیگر نمی‌خواهم با Ana ملاقات کنم", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("می‌خواهم با Ana ملاقات کنم", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("نمی‌خواهم با برادرم ملاقات کنم", ["Ana"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["دوباره ممنونم", "neutral", false],
      ["خیلی ممنونم", "neutral", false],
      ["ممنونم", "neutral", false],
      ["مطمئن نیستم که می‌خواهم دوباره او را ببینم", "neutral", false],
      ["شاید می‌خواهم دوباره او را ببینم", "neutral", false],
      ["شاید می‌خواهم دوباره Ana را ببینم", "neutral", false],
      ["مطمئن نیستم که می‌خواهم دوباره Ana را ببینم", "neutral", false],
      ["شاید می‌خواهم Ana را دوباره ببینم", "neutral", false],
      ["می‌خواهم دوباره Ana را ببینم، اما مطمئن نیستم", "neutral", false],
      ["مطمئن نیستم، اما می‌خواهم دوباره او را ببینم", "neutral", true],
      ["مطمئن نیستم، اما می‌خواهم دوباره Ana را ببینم", "neutral", true],
      ["از قهوه خوشم می‌آید", "neutral", false],
      ["از غذا خوشم آمد", "neutral", false],
      ["از آهنگ خوشم می‌آید", "neutral", false],
      ["از فیلم خوشم آمد", "neutral", false],
      ["از قهوه خوشم نمی‌آید", "neutral", false],
      ["قهوه را دوست دارم", "neutral", false],
      ["آهنگ را دوست ندارم", "neutral", false],
      ["قهوه را خیلی دوست دارم", "neutral", false],
      ["ملاقات خسته‌کننده نبود", "neutral", false],
      ["صحبت خسته‌کننده نبود", "neutral", false],
      ["او بی‌ادب نبود", "neutral", false],
      ["احساس ناراحتی نکردم", "neutral", false],
      ["ملاقات بد نبود", "neutral", false],
      ["فضا عجیب نبود", "neutral", false],
      ["فیلم خسته‌کننده بود", "neutral", false],
      ["غذا خیلی خوب بود", "neutral", false],
      ["هوا خوب بود", "neutral", false],
      ["کارکنان بی‌ادب بودند", "neutral", false],
      ["کارکنان مهربان بودند", "neutral", false],
      ["پرسنل بی‌ادب بودند", "neutral", false],
      ["می‌خواهم فیلم را دوباره ببینم", "neutral", false],
      ["نمی‌خواهم فیلم را دوباره ببینم", "neutral", false],
      ["خسته بودم", "neutral", false],
      ["یک قهوه دیگر", "neutral", false],
      ["او فردا می‌آید", "neutral", false],
      ["مطمئن نیستم", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["فیلم خیلی خوب بود", "neutral", false],
      ["صندلی سفت بود", "neutral", false],
      ["it was great, خیلی ممنونم", "positive", false],
      ["قهوه خیلی خوب بود", "neutral", false],
      ["هوا بد بود", "neutral", false],
      ["رستوران خیلی خوب بود", "neutral", false],
      ["فیلم عجیب بود", "neutral", false],
      ["آهنگ خسته‌کننده بود", "neutral", false],
      ["شاید می‌خواهم با Ana ملاقات کنم", "neutral", false],
      ["مطمئن نیستم که می‌خواهم با Ana ملاقات کنم", "neutral", false],
      ["می‌خواهم با برادرم ملاقات کنم", "neutral", false],
      ["نمی‌خواهم با خواهرم ملاقات کنم", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
