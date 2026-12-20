import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Russian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "мне очень понравилось", "встреча прошла отлично",
      "было очень весело", "мы отлично поладили",
      "у нас была химия", "у нас много общего",
      "с ним легко общаться", "с ней легко разговаривать",
      "мы много смеялись", "она очень дружелюбная",
      "он очень дружелюбный", "он очень смешной",
      "всё прошло хорошо", "мы отлично провели время",
      "мне понравилась встреча", "мне она очень понравилась",
      "свидание прошло отлично", "вечер прошёл отлично",
      "мы отлично пообщались", "у нас много общих тем",
      "общаться было легко", "я отлично провёл время",
      "я отлично провела время", "встреча была отличной",
      "разговор был приятным",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "у нас не было химии", "мы не поладили",
      "у нас нет ничего общего", "у нас мало общего",
      "у нас не было общих тем", "он не мой тип",
      "она не мой тип", "мне не понравилось",
      "мне не понравилась встреча", "встреча была скучной",
      "разговор был скучным", "мне было некомфортно",
      "было неловко", "он был грубым",
      "она была грубой", "встреча была ужасной",
      "атмосфера была странной", "ничего особенного",
      "было так себе", "мы не сошлись",
      "не было искры", "он был невежливым",
      "встреча прошла плохо", "мне он не понравился",
      "мне она не понравилась", "нет общих интересов",
      "разговор не задался", "встреча была не очень",
      "свидание было скучным", "мне было не по себе",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "хочу снова видеть её", "хочу ещё раз встретиться",
      "хочу снова встретиться с ним", "хочу встретиться с ней ещё раз",
      "хочу снова видеть Ana", "хочу снова видеть Ana Maria",
      "хочу повторить", "надеюсь, мы ещё увидимся",
      "встреча прошла отлично, хочу снова видеть её", "хочу снова видеть Marko",
      "хочу встретиться с Ana ещё раз", "хочу видеть её",
      "давай встретимся ещё раз", "хочу сделать это снова",
      "хочу её снова видеть", "хочу её видеть",
      "хочу его ещё раз видеть", "хочу их снова видеть",
      "хочу её видеть снова", "хочу снова её видеть",
      "очень хочу её снова видеть",
      "очень хочу снова встретиться с ней",
      "хочу снова встретиться с Ana",
      "хочу с Ana снова встретиться",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "не хочу снова видеть её", "не хочу ещё раз встречаться",
      "не собираюсь снова видеть её", "одного раза достаточно",
      "не хочу повторять", "не хочу больше встречаться",
      "не хочу  снова  видеть  её", "не буду больше встречаться",
      "не хочу снова видеть её.", "нет желания снова видеть её",
      "не хочу снова встречаться", "одного раза хватит",
      "не хочу видеть её", "не очень хочу снова видеть её",
      "не хочу с ней встречаться", "не хочу снова видеться",
      "не хочу снова встретиться с ней",
      "не очень хочу снова встретиться с ней",
      "мы отлично поладили, но я не очень хочу снова встретиться с ней",
      "не хочу встретиться с ней", "не хочу с ней встретиться",
      "не хочу с ней снова встретиться",
      "не очень хочу с ней встретиться",
      "не хочу снова встретиться", "не хочу встретиться снова",
      "не очень хочу встретиться",
      "я не очень хочу сделать это снова",
      "не хочу сделать это снова",
      "не хочу её видеть", "не хочу её снова видеть",
      "не очень хочу её видеть", "не хочу снова её видеть",
      "не собираюсь её видеть", "не хочу его ещё раз видеть",
      "не хочу их видеть снова",
      "она очень дружелюбная, но не хочу её снова видеть",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("не хочу снова видеть Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова видеть Ana", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("не хочу снова видеть Marko", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу видеть Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу встречаться с Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова видеть Ana Maria", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова видеть Ana Maria", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("не хочу с Ana Maria встречаться", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова видеть José", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова видеть José", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("не хочу снова видеть José", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова видеть Robin", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова видеть Robin", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("не хочу снова видеть Jon", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("хочу снова видеть Ana", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("не хочу снова видеть фильм", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("не хочу снова видеть брата", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("не хочу снова видеть её", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова видеть Marko", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("не хочу снова видеть Minh", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу с Minh встречаться", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("может быть, хочу снова видеть Ana", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("не хочу снова видеть сестру", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("не хочу видеть Ana снова", ["Ana"])).toBe(true);
    // Perfective "встретиться" declines in both named word
    // orders, soft refusal included, and only that name.
    expect(againDeclineForCounterpart("не хочу снова встретиться с Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова встретиться с Ana", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("не хочу с Ana встретиться", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу с Ana снова встретиться", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("не очень хочу снова встретиться с Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("не очень хочу с Ana встретиться", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу встретиться с Ana Maria", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу с Ana Maria встретиться", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу встретиться с Ana Maria", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("хочу снова встретиться с Ana", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("хочу с Ana встретиться", ["Ana"])).toBe(false);
    // The comparison key is normalized like the text: NFC,
    // ё-folding, curly apostrophes and collapsed spaces, so
    // an NFD or curly-apostrophe name on file still matches,
    // while an unaccented name stays a distinct person.
    const zoeNfd = "Zoë".normalize("NFD");
    expect(againDeclineForCounterpart("не хочу снова видеть " + zoeNfd, [zoeNfd])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова видеть Zoë", [zoeNfd])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова видеть " + zoeNfd, ["Zoë"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова встретиться с " + zoeNfd, [zoeNfd])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова видеть Zoë", ["Zoe"])).toBe(false);
    expect(againDeclineForCounterpart("не хочу снова видеть Zoe", ["Zoë"])).toBe(false);
    expect(againDeclineForCounterpart("не хочу снова видеть O’Neil", ["O’Neil"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова видеть O’Neil", ["O'Neil"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова видеть O'Neil", ["O’Neil"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова видеть O’Neil", ["Neil"])).toBe(false);
    expect(againDeclineForCounterpart("не хочу снова видеть Алёна", ["Алена"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова видеть Алена", ["Алёна"])).toBe(true);
    expect(againDeclineForCounterpart("не хочу снова видеть Ana Maria", ["Ana  Maria"])).toBe(true);
    // Pronoun-first declines decline the counterpart; a
    // sibling named before the verb never does.
    expect(againDeclineForCounterpart("не хочу её видеть", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("не очень хочу её снова видеть", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("хочу её снова видеть", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("не хочу брата видеть", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("не хочу фильм снова видеть", ["Ana"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["ещё раз спасибо", "neutral", false],
      ["спасибо ещё раз", "neutral", false],
      ["спасибо", "neutral", false],
      ["не уверен, что хочу снова видеть её", "neutral", false],
      ["может быть, хочу снова видеть её", "neutral", false],
      ["может быть, хочу снова видеть Ana", "neutral", false],
      ["не уверен, хочу ли я снова видеть Ana", "neutral", false],
      ["возможно, я хочу ещё раз встретиться", "neutral", false],
      ["хочу снова видеть Ana, но не уверен", "neutral", false],
      ["не уверен, но хочу снова видеть её", "neutral", true],
      ["не уверен, но хочу снова видеть Ana", "neutral", true],
      ["я люблю пить кофе", "neutral", false],
      ["я люблю еду", "neutral", false],
      ["я люблю слушать музыку", "neutral", false],
      ["я люблю смотреть фильмы", "neutral", false],
      ["я не люблю кофе", "neutral", false],
      ["я люблю кофе", "neutral", false],
      ["я не люблю музыку", "neutral", false],
      ["мне нравится кофе", "neutral", false],
      ["встреча не была скучной", "neutral", false],
      ["разговор не был скучным", "neutral", false],
      ["он не грубый", "neutral", false],
      ["мне не было некомфортно", "neutral", false],
      ["встреча не была ужасной", "neutral", false],
      ["атмосфера не была странной", "neutral", false],
      ["фильм был скучным", "neutral", false],
      ["еда была вкусной", "neutral", false],
      ["погода была хорошей", "neutral", false],
      ["официант был грубым", "neutral", false],
      ["официант был дружелюбным", "neutral", false],
      ["персонал был грубым", "neutral", false],
      ["хочу снова посмотреть этот фильм", "neutral", false],
      ["не хочу снова посмотреть этот фильм", "neutral", false],
      ["я устал", "neutral", false],
      ["ещё одну чашку кофе", "neutral", false],
      ["он придёт завтра", "neutral", false],
      ["я не уверен", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["фильм был отличным", "neutral", false],
      ["стул был жёстким", "neutral", false],
      ["it was great, спасибо", "positive", false],
      ["кофе был отличным", "neutral", false],
      ["ресторан был ужасным", "neutral", false],
      ["музыка была отличной", "neutral", false],
      ["до свидания", "neutral", false],
      ["спасибо, до свидания", "neutral", false],
      ["не уверен, что хочу её снова видеть", "neutral", false],
      ["может быть, хочу её видеть", "neutral", false],
      ["хочу её снова видеть, но не уверен", "neutral", false],
      ["не уверен, но хочу её снова видеть", "neutral", true],
      ["не уверен, но не хочу её видеть", "neutral", false],
      ["хочу брата снова видеть", "neutral", false],
      ["не хочу брата видеть", "neutral", false],
      ["хочу фильм снова видеть", "neutral", false],
      ["хочу её снова посмотреть", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
