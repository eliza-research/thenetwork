import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Ukrainian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "мені дуже сподобалося", "зустріч була чудова",
      "зустріч була дуже приємна", "розмова була цікавою",
      "було дуже класно", "було весело",
      "ми одразу знайшли спільну мову", "між нами була хімія",
      "з нею легко спілкуватися", "легко розмовляти",
      "багато сміялися", "добре провели час",
      "чудово провели час", "у нас багато спільного",
      "вона дуже мила", "він дуже смішний",
      "вона дуже цікава", "приємно було познайомитися",
      "рада знайомству", "все пройшло добре",
      "було дуже приємно", "спілкування було дуже приємним",
      "вечір був чудовий", "ми одразу порозумілися",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "хімії не було", "між нами не було хімії",
      "ми не знайшли спільної мови", "ми не зійшлися характерами",
      "у нас нічого спільного", "мало спільного",
      "не мій тип", "це не для мене",
      "мені не сподобалося", "зустріч мені не сподобалася",
      "було нудно", "розмова була нудною",
      "він дуже нудний", "мені було незручно",
      "почувалася незручно", "було ніяково",
      "почувався ніяково", "він був дуже грубий",
      "вона поводилася грубо", "він був дуже холодним",
      "зустріч була жахлива", "було жахливо",
      "вона дуже дивна", "було якось дивно",
      "так собі", "нічого особливого",
      "зустріч не вдалася", "все пройшло погано",
      "зовсім не весело",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "хочу зустрітися ще раз", "хочу ще раз побачитися",
      "хотіла б зустрітися ще раз", "хотів би побачитися ще раз",
      "давай зустрінемося ще раз", "давай побачимося ще",
      "сподіваюся, ще зустрінемося", "зустрінемося ще раз",
      "з радістю зустрінуся ще раз", "хочу зустрітися з нею ще раз",
      "було дуже класно, хочу зустрітися ще раз",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("declines read as no again", () => {
    const decline = [
      "не хочу більше зустрічатися", "не хочу зустрічатися ще раз",
      "більше не хочу бачитися", "не хочу більше бачитися з ним",
      "не хочу зустрічатися з нею ще раз", "одного разу достатньо",
      "не бачу сенсу зустрічатися ще раз",
      "більше не хочу зустрічатися з тобою",
      "не хочу зустрітися ще раз", "не хочу побачитися ще раз",
      "більше не хочу побачитися", "не хочу зустрітись ще раз",
      "не хочу побачитись ще раз", "не хотіла б зустрітися ще раз",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("не хочу більше зустрічатися з Марією", ["Марія"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу більше зустрічатися з Марією", ["Ян"])).toBe(false);
    expect(againDeclineForCounterpart("більше не хочу бачитися з Олегом", ["Олег"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу більше зустрічатися з Андрієм", ["Андрій"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу зустрічатися з Marie ще раз", ["Marie"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу більше зустрічатися з Оленою", ["Олена"])).toBe(true);
    expect(againDeclineForCounterpart("хочу зустрітися з Марією ще раз", ["Марія"])).toBe(false);
    expect(againDeclineForCounterpart("не хочу зустрітися з Марією ще раз", ["Марія"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу зустрітися з Марією ще раз", ["Ян"])).toBe(false);
    expect(feedbackOf("не хочу зустрітися ще раз").again).toBe(false);
    expect(feedbackOf("хочу зустрітися ще раз").again).toBe(true);
  });

  test("negated fun is negative in Ukrainian as in English", () => {
    expect(feedbackOf("It was not fun.").sentiment).toBe("negative");
    expect(feedbackOf("Не було весело.").sentiment).toBe("negative");
    expect(feedbackOf("було весело").sentiment).toBe("positive");
  });

  test("a film aside does not swallow separate counterpart praise", () => {
    expect(feedbackOf("Фільм був класний, а зустріч була чудова.").sentiment).toBe("positive");
    expect(feedbackOf("фільм був класний").sentiment).toBe("neutral");
    expect(feedbackOf("фільм був дуже нудний").sentiment).toBe("neutral");
  });

  test("uppercase and punctuation preserve positive feedback", () => {
    expect(feedbackOf("«ЗУСТРІЧ БУЛА ЧУДОВА!»").sentiment).toBe("positive");
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["ще раз дякую", "neutral", false],
      ["дякую", "neutral", false],
      ["дуже дякую", "neutral", false],
      ["дякую ще раз", "neutral", false],
      ["не впевнена, що хочу зустрітися ще раз", "neutral", false],
      ["не знаю, чи хочу зустрічатися ще раз", "neutral", false],
      ["не було нудно", "neutral", false],
      ["розмова не була нудною", "neutral", false],
      ["він не був грубим", "neutral", false],
      ["не було незручно", "neutral", false],
      ["не було ніяково", "neutral", false],
      ["фільм був дуже нудний", "neutral", false],
      ["їжа була чудова", "neutral", false],
      ["погода була чудова", "neutral", false],
      ["офіціант був дуже грубий", "neutral", false],
      ["хочу ще раз подивитися фільм", "neutral", false],
      ["я дуже втомлена", "neutral", false],
      ["хочу ще кави", "neutral", false],
      ["він завтра приїжджає", "neutral", false],
      ["не знаю", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["вечеря була чудова", "neutral", false],
      ["зустріч завтра о сьомій", "neutral", false],
      ["фільм був дуже цікавий", "neutral", false],
      ["стілець був незручний", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
