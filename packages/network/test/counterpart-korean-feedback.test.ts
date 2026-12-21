import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Korean counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "정말 즐거웠어요", "너무 즐거웠어요",
      "즐거운 시간이었어요", "좋은 시간이었어요",
      "정말 좋았어요", "만나서 반가웠어요",
      "이야기하기 편했어요", "대화가 잘 통했어요",
      "잘 맞았어요", "서로 잘 맞았어요",
      "공통점이 많았어요", "공통 관심사가 많았어요",
      "많이 웃었어요", "정말 친절했어요",
      "재미있는 사람이었어요", "친절한 사람이었어요",
      "친근했어요", "대화가 즐거웠어요",
      "데이트가 즐거웠어요", "멋진 사람이었어요",
      "인상이 좋았어요", "편하게 이야기했어요",
      "시간이 금방 갔어요", "편안했어요",
      "정말 인상이 좋았어요",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "잘 안 맞았어요", "서로 안 맞았어요",
      "공통점이 없었어요", "공통 관심사가 없었어요",
      "대화가 안 통했어요", "제 타입이 아니었어요",
      "제 취향이 아니었어요", "즐겁지 않았어요",
      "별로 즐겁지 않았어요", "대화가 지루했어요",
      "데이트가 지루했어요", "지루한 시간이었어요",
      "불편했어요", "어색했어요",
      "분위기가 어색했어요", "분위기가 이상했어요",
      "무례한 사람이었어요", "정말 무례했어요",
      "최악의 시간이었어요", "데이트가 최악이었어요",
      "애매한 느낌이었어요", "느낌이 애매했어요",
      "별로 안 맞았어요", "대화가 이어지지 않았어요",
      "할 이야기가 없었어요", "재미없었어요",
      "별로 재미없었어요", "대화가 재미없었어요",
      "궁합이 안 맞았어요", "통하는 게 없었어요",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "다시 만나고 싶어요", "또 만나고 싶어요",
      "다시 만나고 싶습니다", "그녀를 다시 만나고 싶어요",
      "그를 다시 만나고 싶어요", "Ana를 다시 만나고 싶어요",
      "Ana Maria를 다시 만나고 싶어요", "꼭 다시 만나고 싶어요",
      "다시 이야기하고 싶어요", "또 이야기하고 싶어요",
      "다시 만나요", "다음에도 만나고 싶어요",
      "다시 데이트하고 싶어요", "Ana와 또 만나고 싶어요",
      // Informal and formal endings read the same as polite:
      "다시 만나고 싶어", "또 만나고 싶어",
      "Ana를 다시 만나고 싶어", "그녀를 다시 만나고 싶어",
      "다시 이야기하고 싶어", "다음에도 만나고 싶어",
      "Ana를 다시 만나고 싶습니다",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "다시 만나고 싶지 않아요", "또 만나고 싶지 않아요",
      "만나고 싶지 않아요", "더 이상 만나고 싶지 않아요",
      "그녀를 다시 만나고 싶지 않아요", "한 번이면 충분해요",
      "한 번으로 충분합니다", "다시 만날 생각은 없어요",
      "만날 생각은 없어요", "다시 만나고 싶지 않습니다",
      "다시  만나고 싶지 않아요", "다시 이야기하고 싶지 않아요",
      "또 이야기하고 싶지 않아요", "그를 만나고 싶지 않아요",
      "다시 만나고 싶지는 않아요", "만나고 싶다는 생각은 안 들어요",
      // Informal decline endings decline too:
      "다시 만나고 싶지 않아", "또 만나고 싶지 않아",
      "만나고 싶지 않아", "다시 만나고 싶지는 않아",
      "다시 이야기하고 싶지 않아",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("Ana를 다시 만나고 싶지 않아요", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana를 다시 만나고 싶지 않아요", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("Marko를 다시 만나고 싶지 않아요", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("Ana를 만나고 싶지 않아요", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana와 다시 만나고 싶지 않아요", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana Maria를 다시 만나고 싶지 않아요", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("Ana Maria를 다시 만나고 싶지 않아요", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Ana Maria와 또 만나고 싶지 않아요", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("José를 다시 만나고 싶지 않아요", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("José를 다시 만나고 싶지 않아요", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("José를 다시 만나고 싶지 않아요", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("Robin를 다시 만나고 싶지 않아요", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("Robin를 다시 만나고 싶지 않아요", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("Jon를 다시 만나고 싶지 않아요", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("Ana를 다시 만나고 싶어요", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("영화를 다시 보고 싶어요", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("형을 다시 만나고 싶지 않아요", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("그녀를 다시 만나고 싶지 않아요", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Marko를 다시 만나고 싶지 않아요", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Minh를 다시 만나고 싶지 않아요", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("Minh와 다시 만나고 싶지 않아요", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("Ana를 다시 만나고 싶을지 모르겠어요", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("여동생을 다시 만나고 싶지 않아요", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Ana 씨를 다시 만나고 싶지 않아요", ["Ana"])).toBe(true);
    // Consonant-final particles keep the named target too:
    // "을" / "과" / "이랑" decline Robin, never Ana.
    expect(againDeclineForCounterpart("Robin을 다시 만나고 싶지 않아요", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Robin을 다시 만나고 싶지 않아요", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("Robin를 다시 만나고 싶지 않아요", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Robin과 다시 만나고 싶지 않아요", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Robin과 다시 만나고 싶지 않아요", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("Robin이랑 다시 만나고 싶지 않아요", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("Robin이랑 다시 만나고 싶지 않아요", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("Ana Kim을 다시 만나고 싶지 않아요", ["Ana Kim"])).toBe(true);
    expect(againDeclineForCounterpart("Ana Kim을 다시 만나고 싶지 않아요", ["Ana"])).toBe(false);
    expect(feedbackOf("Robin을 다시 만나고 싶지 않아요").again).toBe(false);
    expect(feedbackOf("Robin을 다시 만나고 싶어요").again).toBe(true);
    expect(againDeclineForCounterpart("Robin을 다시 만나고 싶어요", ["Robin"])).toBe(false);
    expect(againDeclineForCounterpart("Robin을 다시 만나고 싶을지 모르겠어요", ["Robin"])).toBe(false);
    expect(againDeclineForCounterpart("형과 다시 만나고 싶지 않아요", ["Ana"])).toBe(false);
    // Informal named decline keeps its name too:
    expect(againDeclineForCounterpart("Ana를 다시 만나고 싶지 않아", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("Ana를 다시 만나고 싶지 않아", ["Marko"])).toBe(false);
    // Family/friend guard shares every decline ending, so a
    // brother, bare 동생, parent or friend refusal in any
    // register never declines the counterpart on file:
    expect(againDeclineForCounterpart("형을 다시 만나고 싶지는 않아요", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("형을 다시 만나고 싶지 않아", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("동생을 다시 만나고 싶지 않아요", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("동생과 다시 만나고 싶지 않아요", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("동생을 다시 만나고 싶지 않아", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("엄마를 다시 만나고 싶지 않아요", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("아빠를 다시 만나고 싶지 않아", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("친구를 다시 만나고 싶지 않아", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("의자가 불편했어요. 다시 만나고 싶지 않아요", [])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["감사합니다", "neutral", false],
      ["정말 감사합니다", "neutral", false],
      ["감사해요", "neutral", false],
      ["다시 만나고 싶을지 모르겠어요", "neutral", false],
      ["다시 만나고 싶은지 모르겠어요", "neutral", false],
      ["Ana를 다시 만나고 싶을지 모르겠어요", "neutral", false],
      ["아마 다시 만나고 싶어요", "neutral", false],
      ["어쩌면 다시 만나고 싶어요", "neutral", false],
      ["다시 만나고 싶지만 아직 모르겠어요", "neutral", false],
      ["모르겠지만 다시 만나고 싶어요", "neutral", true],
      ["모르겠지만 Ana를 다시 만나고 싶어요", "neutral", true],
      ["다시 이야기하고 싶을지 모르겠어요", "neutral", false],
      ["커피가 맛있었어요", "neutral", false],
      ["음식이 맛있었어요", "neutral", false],
      ["요리가 맛있었어요", "neutral", false],
      ["영화가 재미있었어요", "neutral", false],
      ["영화가 재미없었어요", "neutral", false],
      ["영화가 지루했어요", "neutral", false],
      ["음악이 좋았어요", "neutral", false],
      ["날씨가 좋았어요", "neutral", false],
      ["날씨가 나빴어요", "neutral", false],
      ["직원이 친절했어요", "neutral", false],
      ["직원이 무례했어요", "neutral", false],
      ["스태프가 친절했어요", "neutral", false],
      ["스태프가 무례했어요", "neutral", false],
      // Staff praise and criticism stay neutral under every
      // subject/topic particle (이/가/은/는), with or without
      // 정말; bare 정말 친절했어요 above stays positive.
      ["직원은 정말 친절했어요", "neutral", false],
      ["직원은 정말 무례했어요", "neutral", false],
      ["직원이 정말 친절했어요", "neutral", false],
      ["직원이 정말 무례했어요", "neutral", false],
      ["스태프는 정말 친절했어요", "neutral", false],
      ["스태프는 정말 무례했어요", "neutral", false],
      ["직원은 인상이 좋았어요", "neutral", false],
      ["형과 다시 만나고 싶지 않아요", "neutral", false],
      ["형이랑 다시 만나고 싶어요", "neutral", false],
      ["Robin을 다시 만나고 싶을지 모르겠어요", "neutral", false],
      ["식당이 좋았어요", "neutral", false],
      ["식당이 끔찍했어요", "neutral", false],
      ["의자가 딱딱했어요", "neutral", false],
      ["커피를 좋아해요", "neutral", false],
      ["커피는 좋아하지 않아요", "neutral", false],
      ["음악 듣는 걸 좋아해요", "neutral", false],
      ["영화 보는 걸 좋아해요", "neutral", false],
      ["영화를 다시 보고 싶어요", "neutral", false],
      ["형을 다시 만나고 싶어요", "neutral", false],
      ["여동생을 다시 만나고 싶지 않아요", "neutral", false],
      // Family/friend repeat requests stay unread in every
      // register (formal 싶습니다 and informal 싶어 included),
      // bare 동생 and parents too; the bare formal control
      // "다시 만나고 싶습니다" above still reads again:
      ["형을 다시 만나고 싶습니다", "neutral", false],
      ["형을 다시 만나고 싶어", "neutral", false],
      ["동생을 다시 만나고 싶어요", "neutral", false],
      ["동생을 다시 만나고 싶습니다", "neutral", false],
      ["동생을 다시 만나고 싶어", "neutral", false],
      ["엄마를 다시 만나고 싶어요", "neutral", false],
      ["아빠를 다시 만나고 싶습니다", "neutral", false],
      ["친구를 다시 만나고 싶습니다", "neutral", false],
      ["아마 다시 만나고 싶어", "neutral", false],
      ["아마 다시 만나고 싶습니다", "neutral", false],
      // A chair complaint is not counterpart-negative and
      // does not swallow a repeat request; bare 불편했어요
      // above stays negative:
      ["의자가 불편했어요", "neutral", false],
      ["의자는 정말 불편했어요", "neutral", false],
      ["의자가 불편했어요. 다시 만나고 싶어요", "neutral", true],
      ["의자가 불편했어요. 다시 만나고 싶어", "neutral", true],
      ["정말 친절했어요. 의자가 불편했어요", "positive", false],
      ["대화는 지루하지 않았어요", "neutral", false],
      ["어색하지 않았어요", "neutral", false],
      ["그는 무례하지 않았어요", "neutral", false],
      ["불편하지 않았어요", "neutral", false],
      ["분위기는 이상하지 않았어요", "neutral", false],
      ["피곤해요", "neutral", false],
      ["배고파요", "neutral", false],
      ["내일은 일해요", "neutral", false],
      ["내일 봐요", "neutral", false],
      ["안녕히 가세요", "neutral", false],
      ["잘 가요", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
