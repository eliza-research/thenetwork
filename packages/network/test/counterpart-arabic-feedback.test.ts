import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Arabic counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "استمتعت كثيرا", "استمتعت كثيراً",
      "كان اللقاء رائعا", "كان الحديث رائعا",
      "كانت الأمسية رائعة", "كان اللقاء جميلا",
      "استمتعت بلقائه", "كان بيننا انسجام كبير",
      "لدينا الكثير من القواسم المشتركة", "كان الحديث معه سهلا",
      "ضحكنا كثيرا", "هو لطيف جدا",
      "هي لطيفة جدا", "هو ودود جدا",
      "سار كل شيء على ما يرام", "قضينا وقتا جميلا معا",
      "أعجبني كثيرا", "أعجبتني كثيرا",
      "استمتعت بوقتي", "كان اللقاء ممتعا",
      "كانت المحادثة ممتعة", "هو مضحك جدا",
      "بيننا انسجام كبير", "لدينا قواسم مشتركة كثيرة",
      "استمتعت بالحديث معه",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "لا يوجد انسجام بيننا", "ليس بيننا انسجام",
      "لا شيء مشترك بيننا", "ليس لدينا شيء مشترك",
      "ليس من نوعي", "ليس من النوع الذي يعجبني",
      "لم أستمتع بلقائه", "لم يعجبني",
      "لم يكن اللقاء جيدا", "كان اللقاء مملا",
      "كان الحديث مملا", "شعرت بعدم الارتياح",
      "كان وقحا جدا", "هو وقح",
      "كان اللقاء سيئا جدا", "كان الجو غريبا",
      "لم يكن شيئا مميزا", "لم يكن الحديث جيدا",
      "هو ليس لطيفا", "هي ليست ودودة",
      "كانت المحادثة مملة", "كان اللقاء مملا جدا",
      "شعرت بالحرج", "كان اللقاء محرجا",
      "لم أستمتع بوقتي", "لا انسجام بيننا",
      "ليس لدينا قواسم مشتركة", "لم يكن اللقاء ممتعا",
      "لا يوجد أي انسجام بيننا", "لم يعجبني اللقاء",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "أريد أن أراه مرة أخرى", "أود أن أراه مرة أخرى",
      "أريد مقابلته مرة أخرى", "أريد أن ألتقي به مرة أخرى",
      "أريد أن أرى Ana مرة أخرى", "أريد رؤية Ana مرة أخرى",
      "أريد أن أفعل هذا مرة أخرى", "آمل أن نلتقي مرة أخرى",
      "كان اللقاء رائعا، أريد أن أراه مرة أخرى",
      "أريد أن أرى Marko مرة أخرى", "أريد أن أرى Ana Maria مرة أخرى",
      "أريد أن أراه", "دعنا نلتقي مرة أخرى",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "لا أريد أن أراه مرة أخرى", "لا أريد مقابلته مرة أخرى",
      "لا أود أن أراه مرة أخرى", "مرة واحدة تكفي",
      "لا أنوي رؤيته مرة أخرى", "لا أريد أن أفعل هذا مرة أخرى",
      "لا أريد  أن  أراه  مرة  أخرى", "لم أعد أرغب في رؤيته مرة أخرى",
      "لا أريد أن أراه مرة أخرى.", "لا أريد رؤيته مرة أخرى",
      "لا أريد أن نلتقي مرة أخرى", "مرة واحدة تكفي.",
      "لا أريد أن أراه", "لا أريد مقابلته مجددا",
      "لا أريد أن ألتقي به مرة أخرى", "لا أرغب في رؤيته مرة أخرى",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("لا أريد أن أرى Ana مرة أخرى", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("لا أريد أن أرى Ana مرة أخرى", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("لا أريد أن أرى Marko مرة أخرى", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("لا أريد رؤية Ana مرة أخرى", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("لا أريد أن أرى Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("لا أريد أن أرى Ana Maria مرة أخرى", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("لا أريد أن أرى Ana Maria مرة أخرى", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("لا أريد رؤية Ana Maria مرة أخرى", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("لا أريد أن أرى José مرة أخرى", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("لا أريد أن أرى José مرة أخرى", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("لا أريد أن أرى José مرة أخرى", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("لا أريد أن أرى Robin مرة أخرى", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("لا أريد أن أرى Robin مرة أخرى", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("لا أريد أن أرى Jon مرة أخرى", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("أريد أن أرى Ana مرة أخرى", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("لا أريد أن أرى الفيلم مرة أخرى", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("لا أريد أن أرى أخي مرة أخرى", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("لا أريد أن أراه مرة أخرى", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("لا أريد أن أرى Marko مرة أخرى", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("لا أريد أن أرى Minh مرة أخرى", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("لا أريد رؤية Minh مرة أخرى", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("ربما أريد أن أرى Ana مرة أخرى", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("لا أريد أن أرى أختي مرة أخرى", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("لا أريد مقابلة Ana مرة أخرى", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["شكرا مرة أخرى", "neutral", false],
      ["شكرا جزيلا", "neutral", false],
      ["شكرا", "neutral", false],
      ["لست متأكدا أنني أريد أن أراه مرة أخرى", "neutral", false],
      ["ربما أريد أن أراه مرة أخرى", "neutral", false],
      ["ربما أريد أن أرى Ana مرة أخرى", "neutral", false],
      ["لست متأكدا أنني أريد أن أرى Ana مرة أخرى", "neutral", false],
      ["ربما أريد رؤية Ana مرة أخرى", "neutral", false],
      ["أريد أن أرى Ana مرة أخرى، لكن لست متأكدا", "neutral", false],
      ["لست متأكدا، لكن أريد أن أراه مرة أخرى", "neutral", true],
      ["لست متأكدا، لكن أريد أن أرى Ana مرة أخرى", "neutral", true],
      ["أعجبتني القهوة", "neutral", false],
      ["أعجبني الطعام", "neutral", false],
      ["أعجبتني الموسيقى", "neutral", false],
      ["أعجبني الفيلم", "neutral", false],
      ["لم تعجبني القهوة", "neutral", false],
      ["أحب القهوة", "neutral", false],
      ["لا أحب الموسيقى", "neutral", false],
      ["أحب القهوة كثيرا", "neutral", false],
      ["لم يكن اللقاء مملا", "neutral", false],
      ["لم يكن الحديث مملا", "neutral", false],
      ["لم يكن وقحا", "neutral", false],
      ["لم أشعر بعدم الارتياح", "neutral", false],
      ["لم يكن اللقاء سيئا", "neutral", false],
      ["لم يكن الجو غريبا", "neutral", false],
      ["كان الفيلم مملا", "neutral", false],
      ["كان الطعام رائعا", "neutral", false],
      ["كان الطقس جميلا", "neutral", false],
      ["كان الموظفون وقحين", "neutral", false],
      ["كان الموظفون لطفاء", "neutral", false],
      ["كان العاملون وقحين", "neutral", false],
      ["أريد أن أرى الفيلم مرة أخرى", "neutral", false],
      ["لا أريد أن أرى الفيلم مرة أخرى", "neutral", false],
      ["كنت متعبا", "neutral", false],
      ["قهوة أخرى من فضلك", "neutral", false],
      ["سيأتي غدا", "neutral", false],
      ["لست متأكدا", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["كان الفيلم رائعا", "neutral", false],
      ["كان الكرسي صلبا", "neutral", false],
      ["it was great، شكرا جزيلا", "positive", false],
      ["كانت القهوة رائعة", "neutral", false],
      ["كان الطقس سيئا", "neutral", false],
      ["كان المطعم رائعا", "neutral", false],
      ["كان الفيلم غريبا", "neutral", false],
      ["كانت الموسيقى مملة", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
