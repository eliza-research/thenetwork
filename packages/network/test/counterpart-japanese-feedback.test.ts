import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Japanese counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "とても楽しかった", "すごく楽しかった",
      "楽しい時間だった", "素敵な時間だった",
      "いい時間だった", "とてもよかった",
      "会えてよかった", "話しやすかった",
      "話が弾んだ", "気が合った",
      "共通点が多かった", "共通の話題が多かった",
      "たくさん笑った", "とても優しかった",
      "面白い人だった", "優しい人だった",
      "親しみやすかった", "会話が楽しかった",
      "デートが楽しかった", "素敵な人だった",
      "感じがよかった", "楽しく話せた",
      "時間があっという間だった", "居心地がよかった",
      "とても感じがよかった",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "気が合わなかった", "共通点がなかった",
      "共通の話題がなかった", "話が合わなかった",
      "タイプじゃなかった", "タイプではなかった",
      "楽しくなかった", "あまり楽しくなかった",
      "会話が退屈だった", "デートが退屈だった",
      "退屈な時間だった", "居心地が悪かった",
      "気まずかった", "雰囲気が気まずかった",
      "雰囲気が変だった", "失礼な人だった",
      "とても失礼だった", "最悪な時間だった",
      "デートは最悪だった", "微妙な感じだった",
      "感じが微妙だった", "あまり合わなかった",
      "会話が続かなかった", "話すことがなかった",
      "楽しめなかった", "あまり楽しめなかった",
      "会話がつまらなかった", "相性が悪かった",
      "相性がよくなかった", "合わないと思った",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "また会いたい", "もう一度会いたい",
      "また会いたいです", "彼女にまた会いたい",
      "彼にまた会いたい", "Anaにまた会いたい",
      "Ana Mariaにまた会いたい", "ぜひまた会いたい",
      "また話したい", "もう一度話したい",
      "また会いましょう", "次も会いたい",
      "またデートしたい", "Anaともう一度会いたい",
      "また会えたら嬉しい", "もう一度会えたら嬉しい",
      "また会えたらうれしい", "Anaにまた会えたら嬉しい",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "また会いたくない", "もう一度会いたくない",
      "会いたくない", "もう会いたくない",
      "彼女にまた会いたくない", "一度で十分",
      "一回で十分です", "また会うつもりはない",
      "会うつもりはない", "また会いたいとは思わない",
      "また  会いたくない", "また話したくない",
      "もう一度話したくない", "彼に会いたくない",
      "また会いたくないです", "会いたいとは思わない",
      "また会いたくありません", "会いたくありません",
      "もう会いたくありません", "また会いたいとは思いません",
      "会いたいとは思いません", "また話したくありません",
      "また会うつもりはありません", "彼女にまた会いたくありません",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("Anaにまた会いたくない", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Anaにまた会いたくない", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("Markoにまた会いたくない", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("Anaに会いたくない", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Anaとはまた会いたくない", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana Mariaにまた会いたくない", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("Ana Mariaにまた会いたくない", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Ana Mariaとはもう会いたくない", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("Joséにまた会いたくない", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("Joséにまた会いたくない", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("Joséにまた会いたくない", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("Robinにまた会いたくない", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("Robinにまた会いたくない", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("Jonにまた会いたくない", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("Anaにまた会いたい", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("映画をまた見たい", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("兄にまた会いたくない", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("彼女にまた会いたくない", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Markoにまた会いたくない", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Minhにまた会いたくない", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("Minhとまた会いたくない", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("Anaにまた会いたいかわからない", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("妹にまた会いたくない", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Anaさんにまた会いたくない", ["Ana"])).toBe(true);
    // Every refusal register keeps its name: a polite or
    // formal refusal of Ana declines Ana only, never Marko,
    // and never reads as a request to meet again.
    for (const sample of [
      "Anaにまた会いたいとは思わない",
      "Anaにまた会いたいとは思いません",
      "Anaにまた会いたくありません",
      "Anaとはまた会いたくありません",
      "Anaとまた会いたいとは思いません",
      "Anaさんにまた会いたくありません",
    ]) {
      expect(againDeclineForCounterpart(sample, ["Ana"]), sample).toBe(true);
      expect(againDeclineForCounterpart(sample, ["Marko"]), sample).toBe(false);
      expect(feedbackOf(sample, ["Ana"]).again, sample).toBe(false);
    }
    expect(againDeclineForCounterpart("Ana Mariaにまた会いたくありません", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("Ana Mariaにまた会いたくありません", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Anaにまた会えたら嬉しい", ["Ana"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["ありがとう", "neutral", false],
      ["ありがとうございました", "neutral", false],
      ["本当にありがとう", "neutral", false],
      ["また会いたいかわからない", "neutral", false],
      ["また会いたいかどうか分からない", "neutral", false],
      ["Anaにまた会いたいかわからない", "neutral", false],
      ["たぶんまた会いたい", "neutral", false],
      ["もしかしたらまた会いたい", "neutral", false],
      ["また会いたいけど、まだわからない", "neutral", false],
      ["わからないけど、また会いたい", "neutral", true],
      ["わからないけど、Anaにまた会いたい", "neutral", true],
      ["また話したいかわからない", "neutral", false],
      ["コーヒーが美味しかった", "neutral", false],
      ["食事が美味しかった", "neutral", false],
      ["料理が美味しかった", "neutral", false],
      ["映画が面白かった", "neutral", false],
      ["映画がつまらなかった", "neutral", false],
      ["映画が退屈だった", "neutral", false],
      ["音楽がよかった", "neutral", false],
      ["天気がよかった", "neutral", false],
      ["天気が悪かった", "neutral", false],
      ["店員が優しかった", "neutral", false],
      ["店員が失礼だった", "neutral", false],
      ["スタッフが親切だった", "neutral", false],
      ["スタッフが失礼だった", "neutral", false],
      ["レストランがよかった", "neutral", false],
      ["レストランがひどかった", "neutral", false],
      ["椅子が硬かった", "neutral", false],
      ["コーヒーが好き", "neutral", false],
      ["コーヒーは好きじゃない", "neutral", false],
      ["音楽を聴くのが好き", "neutral", false],
      ["映画を見るのが好き", "neutral", false],
      ["映画をまた見たい", "neutral", false],
      ["兄にまた会いたい", "neutral", false],
      ["妹にまた会いたくない", "neutral", false],
      ["兄にまた会いたくありません", "neutral", false],
      ["兄にまた会いたいとは思いません", "neutral", false],
      ["兄にまた会えたら嬉しい", "neutral", false],
      ["会話は退屈じゃなかった", "neutral", false],
      ["気まずくなかった", "neutral", false],
      ["彼は失礼じゃなかった", "neutral", false],
      ["居心地は悪くなかった", "neutral", false],
      ["雰囲気は変じゃなかった", "neutral", false],
      ["疲れた", "neutral", false],
      ["お腹が空いた", "neutral", false],
      ["明日は仕事", "neutral", false],
      ["また明日", "neutral", false],
      ["またね", "neutral", false],
      ["さようなら", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
