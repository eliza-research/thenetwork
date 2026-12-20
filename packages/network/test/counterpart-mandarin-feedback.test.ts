import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Mandarin counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "我玩得很开心", "我玩得很開心",
      "这次见面很棒", "见面很愉快",
      "我们很合拍", "我们之间很有火花",
      "我们有很多共同点", "和他聊天很轻松",
      "聊得很开心", "她很友善",
      "他很友好", "他很幽默",
      "一切都很顺利", "我们相处得很愉快",
      "我很喜欢这次见面", "我很喜欢她",
      "这次约会很棒", "晚上很愉快",
      "我们笑了很多", "很有默契",
      "有很多共同话题", "聊天很轻松",
      "我很享受这次见面", "这次见面很开心",
      "聊得很投机", "妳很友善",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "我们之间没有火花", "我们不太合拍",
      "没有共同点", "没什么共同话题",
      "不是我喜欢的类型", "不是我的菜",
      "我玩得不开心", "我不喜欢这次见面",
      "见面很无聊", "聊天很无聊",
      "我感到不舒服", "气氛很尴尬",
      "他很粗鲁", "她没礼貌",
      "这次见面很糟糕", "气氛很奇怪",
      "没什么特别的", "感觉很一般",
      "聊不来", "话不投机",
      "他不太友好", "这次见面不开心",
      "见面不愉快", "我不喜欢他",
      "对她没感觉", "没有默契",
      "共同点很少", "聊天不顺利",
      "这次见面不好", "见面很一般",
      "这次见面没什么特别的", "她没什么特别的",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "我想再见她", "我希望能再见她",
      "我想再约她", "我想和她再见面",
      "我想再见 Ana", "我想再见 Ana Maria",
      "我想再这样做一次", "期待下次见面",
      "这次见面很棒，我想再见她", "我想再见 Marko",
      "我想和 Ana 再见面", "我想见她",
      "我们再见面吧", "我想再來一次",
      "我想再見妳", "我希望下次还能见面",
      "我不确定，但是我想再这样做一次",
      "我不确定，但是我想再来一次",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "不想再见她了", "不想再约她了",
      "我不打算再见她", "一次就够了",
      "不想再这样做了", "不想再来一次",
      "不想  再见  她  了", "我不会再见她了",
      "不想再见她了。", "没兴趣再见她",
      "不想再见面了", "见一次就够了",
      "不想见她了", "不太想再见她",
      "不想和她再见面了", "不是很想再见她",
      "不想再見妳了",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("不想再见 Ana 了", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("不想再见 Ana 了", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("不想再见 Marko 了", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("不想见 Ana 了", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("不想再见 Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("不想再见 Ana Maria 了", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("不想再见 Ana Maria 了", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("不想和 Ana Maria 再见面了", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("不想再见 José 了", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("不想再见 José 了", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("不想再见 José 了", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("不想再见 Robin 了", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("不想再见 Robin 了", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("不想再见 Jon 了", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("我想再见 Ana", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("不想再看这部电影了", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("不想再见我哥哥了", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("不想再见她了", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("不想再见 Marko 了", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("不想再见 Minh 了", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("不想和 Minh 再见面了", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("也许我想再见 Ana", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("不想再见我姐姐了", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("不想再见王小明了", ["王小明"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["再次感谢", "neutral", false],
      ["谢谢你", "neutral", false],
      ["谢谢", "neutral", false],
      ["我不确定是否想再见她", "neutral", false],
      ["也许我想再见她", "neutral", false],
      ["也许我想再见 Ana", "neutral", false],
      ["我不确定要不要再见 Ana", "neutral", false],
      ["可能我想再见 Ana", "neutral", false],
      ["我想再见 Ana，但是不确定", "neutral", false],
      ["我不确定，但是我想再见她", "neutral", true],
      ["我不确定，但是我想再见 Ana", "neutral", true],
      ["我喜欢喝咖啡", "neutral", false],
      ["我喜欢食物", "neutral", false],
      ["我喜欢听音乐", "neutral", false],
      ["我喜欢看电影", "neutral", false],
      ["我不喜欢咖啡", "neutral", false],
      ["我喜欢咖啡", "neutral", false],
      ["我不喜欢音乐", "neutral", false],
      ["我喜欢咖啡。", "neutral", false],
      ["见面不无聊", "neutral", false],
      ["聊天不无聊", "neutral", false],
      ["他不粗鲁", "neutral", false],
      ["我没有感到不舒服", "neutral", false],
      ["这次见面不糟糕", "neutral", false],
      ["气氛不奇怪", "neutral", false],
      ["电影很无聊", "neutral", false],
      ["食物很好吃", "neutral", false],
      ["天气很好", "neutral", false],
      ["服务员很粗鲁", "neutral", false],
      ["服务员很友好", "neutral", false],
      ["员工很粗鲁", "neutral", false],
      ["我想再看这部电影", "neutral", false],
      ["不想再看这部电影了", "neutral", false],
      ["我很累", "neutral", false],
      ["再来一杯咖啡", "neutral", false],
      ["他明天来", "neutral", false],
      ["我不确定", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["电影很棒", "neutral", false],
      ["椅子很硬", "neutral", false],
      ["it was great，谢谢你", "positive", false],
      ["咖啡很好喝", "neutral", false],
      ["餐厅很糟糕", "neutral", false],
      ["音乐很棒", "neutral", false],
      ["再见", "neutral", false],
      ["谢谢，再见", "neutral", false],
      ["这家餐厅没什么特别的", "neutral", false],
      ["这家餐廳沒什麼特別的", "neutral", false],
      ["这部电影没什么特别的", "neutral", false],
      ["餐厅没什么特别的", "neutral", false],
      ["这家店没什么特别的", "neutral", false],
      ["这部电影感觉很一般", "neutral", false],
      ["我们很合拍，但我不期待下次见面", "positive", false],
      ["我真的不希望下次还能见面", "neutral", false],
      ["我不期待下次见面", "neutral", false],
      ["没期待下次见面", "neutral", false],
      ["我想再这样做一次，但我不确定", "neutral", false],
      ["我想再来一次，但我不确定", "neutral", false],
      ["餐厅环境没什么特别的", "neutral", false],
      ["这部电影剧情没什么特别的", "neutral", false],
      ["我没有期待下次见面", "neutral", false],
      ["我不太期待下次见面", "neutral", false],
      ["我没有希望下次还能见面", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
