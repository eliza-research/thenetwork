import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Kyrgyz counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "абдан жакшы болду", "мага абдан жакты",
      "абдан жагымдуу болду", "сени менен таанышканым жагымдуу болду",
      "сүйлөшүү оңой болду", "маек абдан жакшы болду",
      "жакшы тил табыштык", "орток нерселерибиз көп",
      "көп күлдүк", "ал абдан мээримдүү",
      "ал абдан кызыктуу", "өзүмдү ыңгайлуу сездим",
      "убакыт тез өттү", "абдан таасирдүү болду",
      "жолугушуу абдан жакшы болду", "маек кызыктуу болду",
      "маек жакшы уланды", "бири-бирибизге туура келдик",
      "орток кызыкчылыктарыбыз бар", "аны менен таанышканым жагымдуу болду",
      "өзүмдү абдан жакшы сездим", "таанышканыма кубанычтуумун",
      "ал абдан жакшы адам", "керемет болду",
      "жакшы убакыт өткөрдүк",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "такыр тил табыша алган жокпуз", "бири-бирибизди түшүнгөн жокпуз",
      "химия жок", "арабызда химия жок",
      "орток эч нерсебиз жок", "орток кызыкчылыктарыбыз жок",
      "маек жакшы болгон жок", "ал менин табитим эмес",
      "менин табитим эмес", "менин стилим эмес",
      "мага такыр жаккан жок", "эч ырахат алган жокмун",
      "маек кызыксыз болду", "жолугушуу кызыксыз болду",
      "кызыксыз болду", "өзүмдү ыңгайсыз сездим",
      "кызыктай чөйрө болду", "жагдай кызыктай болду",
      "ал сылык эмес", "ал одоно",
      "ал абдан одоно", "жолугушуу коркунучтуу болду",
      "орточо болду", "сүйлөшө турган эч нерсе болгон жок",
      "маек жакшы жүргөн жок", "өзүмдү чыңалган сездим",
      "мага жаккан жок", "жолугушуу жакшы болгон жок",
      "аны менен сүйлөшүү кыйын болду", "маек абдан кызыксыз болду",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "кайра жолуккум келет", "кубаныч менен кайра жолугушам",
      "кайра сүйлөшкүм келет", "аны менен кайра жолуккум келет",
      "ana менен кайра жолуккум келет", "ana maria менен кайра жолуккум келет",
      "чындыгында кайра жолуккум келет", "кайра көргүм келет",
      "кайра жолугушалы", "кийинки жолу кубаныч менен жолугушам",
      "сени менен кайра жолуккум келет", "ana менен кайра сүйлөшкүм келет",
      "кайра жолугушууну каалайм", "дагы жолуккум келет",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "кайра жолуккум келбейт", "эми жолуккум келбейт",
      "кайра сүйлөшкүм келбейт", "кайра көргүм келбейт",
      "сени менен кайра жолуккум келбейт", "бир жолу жетиштүү",
      "мага бир жолу жетиштүү", "кайра жолугушууну пландабайм",
      "аны менен кайра жолуккум келбейт", "кайра  жолуккум келбейт",
      "эми сүйлөшкүм келбейт", "аны менен кайра сүйлөшкүм келбейт",
      "аны кайра көргүм келбейт", "кайра жолугушабыз деп ойлобойм",
      "экинчи жолугушууну каалабайм", "кайра жолугушууну каалабайм",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana менен кайра жолуккум келбейт", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana менен кайра жолуккум келбейт", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("marko менен кайра жолуккум келбейт", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("кайра ana менен жолуккум келбейт", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana менен кайра сүйлөшкүм келбейт", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria менен кайра жолуккум келбейт", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria менен кайра жолуккум келбейт", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana maria менен эми жолуккум келбейт", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("josé менен кайра жолуккум келбейт", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("josé менен кайра жолуккум келбейт", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("josé менен кайра жолуккум келбейт", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("robin менен кайра жолуккум келбейт", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robin менен кайра жолуккум келбейт", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jon менен кайра жолуккум келбейт", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ana менен кайра жолуккум келет", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("кайра фильм көргүм келет", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("агам менен кайра жолуккум келбейт", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("сени менен кайра жолуккум келбейт", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("marko менен кайра жолуккум келбейт", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("minh менен кайра жолуккум келбейт", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("minh менен кайра сүйлөшкүм келбейт", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("балким ana менен кайра жолуккум келет", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("эжем менен кайра жолуккум келбейт", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("мырза ana менен кайра жолуккум келбейт", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["рахмат", "neutral", false],
      ["чоң рахмат", "neutral", false],
      ["сага чоң рахмат", "neutral", false],
      ["кайра рахмат", "neutral", false],
      ["балким кайра жолуккум келет", "neutral", false],
      ["балким кайра жолугушууну каалайм", "neutral", false],
      ["балким кубаныч менен кайра жолугушам", "neutral", false],
      ["балким ana менен кайра жолуккум келет", "neutral", false],
      ["ишенимдүү эмесмин, кайра жолуккум келет", "neutral", false],
      ["ишенимдүү эмесмин кайра жолуккум келет", "neutral", false],
      ["ишенимдүү эмесмин, ana менен кайра жолуккум келет", "neutral", false],
      ["кайра жолуккум келет, бирок ишенимдүү эмесмин", "neutral", false],
      ["ишенимдүү эмесмин, кайра сүйлөшкүм келеби, жокпу", "neutral", false],
      ["балким кайра жолугушалы", "neutral", false],
      ["ишенимдүү эмесмин, бирок кайра жолуккум келет", "neutral", true],
      ["ишенимдүү эмесмин, бирок ana менен кайра жолуккум келет", "neutral", true],
      ["кофе абдан жакшы болду", "neutral", false],
      ["Кофе да абдан жакшы болду", "neutral", false],
      ["Фильм да кызыксыз болду", "neutral", false],
      ["кофе керемет болду", "neutral", false],
      ["фильм керемет болду", "neutral", false],
      ["кофе да керемет болду", "neutral", false],
      ["кофе да абдан керемет болду", "neutral", false],
      ["тамак да керемет болду", "neutral", false],
      ["музыка да кызыксыз болду", "neutral", false],
      ["ресторан да коркунучтуу болду", "neutral", false],
      ["аба ырайы да абдан жакшы болду", "neutral", false],
      ["аба ырайы керемет болду", "neutral", false],
      ["официант да абдан мээримдүү болду", "neutral", false],
      ["официант да абдан одоно болду", "neutral", false],
      ["тамак абдан жакшы болду", "neutral", false],
      ["фильм абдан жакшы болду", "neutral", false],
      ["фильм кызыксыз болду", "neutral", false],
      ["музыка абдан жакшы болду", "neutral", false],
      ["аба ырайы абдан жакшы болду", "neutral", false],
      ["аба ырайы коркунучтуу болду", "neutral", false],
      ["официант абдан мээримдүү болду", "neutral", false],
      ["официант абдан одоно болду", "neutral", false],
      ["кызматкерлер абдан мээримдүү болду", "neutral", false],
      ["кызматкерлер абдан одоно болду", "neutral", false],
      ["ресторан абдан жакшы болду", "neutral", false],
      ["ресторан коркунучтуу болду", "neutral", false],
      ["отургуч абдан катуу болду", "neutral", false],
      ["кофени жакшы көрөм", "neutral", false],
      ["кофени жактырбайм", "neutral", false],
      ["музыканы жакшы көрөм", "neutral", false],
      ["музыка укканды жакшы көрөм", "neutral", false],
      ["фильм көргөндү жакшы көрөм", "neutral", false],
      ["кайра фильм көргүм келет", "neutral", false],
      ["агам менен кайра жолуккум келбейт", "neutral", false],
      ["эжем менен кайра жолуккум келбейт", "neutral", false],
      ["маек кызыксыз эмес эле", "neutral", false],
      ["өзүмдү ыңгайсыз сезген жокмун", "neutral", false],
      ["ал одоно эмес эле", "neutral", false],
      ["жагдай кызыктай эмес эле", "neutral", false],
      ["жолугушуу коркунучтуу эмес эле", "neutral", false],
      ["чарчадым", "neutral", false],
      ["ачкамын", "neutral", false],
      ["эртең жумушум бар", "neutral", false],
      ["эртең сени көрөм", "neutral", false],
      ["үйгө бара жатам", "neutral", false],
      ["бүгүн жамгыр жаап жатат", "neutral", false],
      ["эртең дагы жумушум бар", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
