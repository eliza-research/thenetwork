import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Thai counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "สนุกมาก", "มีความสุขมาก",
      "เป็นเวลาที่ดีมาก", "ดีใจที่ได้เจอ",
      "คุยง่ายมาก", "บทสนทนาดีมาก",
      "เข้ากันได้ดีมาก", "มีเรื่องเหมือนกันเยอะมาก",
      "หัวเราะเยอะมาก", "ใจดีมาก",
      "เป็นคนสนุก", "เป็นคนใจดี",
      "เป็นกันเองมาก", "บทสนทนาสนุกมาก",
      "เวลาผ่านไปเร็วมาก", "รู้สึกสบายใจมาก",
      "ประทับใจมาก", "การพบกันดีมาก",
      "ดีมากเลย", "คุยกันสบายมาก",
      "การเจอกันสนุกมาก", "เคมีตรงกันมาก",
      "มีความสนใจเหมือนกันเยอะ", "ดีใจที่ได้เจอเธอ",
      "รู้สึกดีมาก",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "เข้ากันไม่ได้เลย", "เข้ากันไม่ได้",
      "เคมีไม่ตรงกัน", "ไม่มีอะไรเหมือนกันเลย",
      "ไม่มีความสนใจร่วมกัน", "บทสนทนาไม่ค่อยดี",
      "เขาไม่ใช่สไตล์ของฉัน", "ไม่ใช่แบบของฉัน",
      "ไม่สนุกเลย", "บทสนทนาน่าเบื่อ",
      "การพบกันน่าเบื่อ", "เป็นเวลาที่น่าเบื่อ",
      "รู้สึกอึดอัด", "อึดอัดมาก",
      "บรรยากาศแปลกๆ", "สถานการณ์แปลกมาก",
      "เขาไม่สุภาพ", "เขาทำตัวไม่สุภาพมาก",
      "เป็นเวลาที่แย่", "การพบกันแย่มาก",
      "ก็ธรรมดาๆ", "ไม่มีอะไรจะคุย",
      "ไม่สนุก", "บทสนทนาไปต่อไม่ได้",
      "รู้สึกเครียด", "ไม่มีความสุขเลย",
      "การพบกันไม่ดีเลย", "บทสนทนาไม่ดีเลย",
      "คุยกับเขายากมาก", "เข้ากันไม่ได้จริงๆ",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "อยากเจออีกครั้ง", "อยากเจออีก",
      "อยากเจอเธออีกครั้ง", "อยากเจอเขาอีกครั้ง",
      "อยากเจอ Ana อีกครั้ง", "อยากเจอ Ana Maria อีกครั้ง",
      "แน่นอนอยากเจออีกครั้ง", "อยากคุยอีกครั้ง",
      "อยากคุยกันอีก", "เจอกันอีกนะ",
      "ครั้งหน้าก็อยากเจอ", "อยากเจอกับ Ana อีกครั้ง",
      "อยากคุยกับ Ana อีกครั้ง", "อยากเจอกันอีกครั้ง",
      "อยากพบอีกครั้ง", "ขอบคุณ อยากพบอีกครั้ง",
      "อยากพบ Ana อีกครั้ง", "อยากพบกับ Ana อีกครั้ง",
      "อยากคุย อีกครั้ง",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ไม่อยากเจออีกแล้ว", "ไม่อยากเจออีก",
      "ไม่อยากเจอ", "ไม่อยากเจออีกต่อไป",
      "ไม่อยากเจอเธออีกแล้ว", "ครั้งเดียวพอ",
      "ครั้งเดียวก็พอ", "ไม่คิดอยากเจออีก",
      "ไม่คิดอยากเจอ", "ไม่อยากเจอกันอีกแล้ว",
      "ไม่อยากเจอ  อีกแล้ว", "ไม่อยากคุยอีกแล้ว",
      "ไม่อยากคุยอีก", "ไม่อยากเจอเขาอีกแล้ว",
      "ไม่อยากคุยกันอีกแล้ว", "ไม่อยากเจอกันอีก",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ไม่อยากเจอ Ana อีกแล้ว", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ไม่อยากเจอ Ana อีกแล้ว", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ไม่อยากเจอ Marko อีกแล้ว", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ไม่อยากเจอ Ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ไม่อยากคุยกับ Ana อีกแล้ว", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ไม่อยากเจอ Ana Maria อีกแล้ว", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ไม่อยากเจอ Ana Maria อีกแล้ว", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ไม่อยากเจอกับ Ana Maria อีกแล้ว", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ไม่อยากเจอ José อีกแล้ว", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ไม่อยากเจอ José อีกแล้ว", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("ไม่อยากเจอ José อีกแล้ว", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ไม่อยากเจอ Robin อีกแล้ว", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("ไม่อยากเจอ Robin อีกแล้ว", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("ไม่อยากเจอ Jon อีกแล้ว", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("อยากเจอ Ana อีกครั้ง", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("อยากดูหนังอีกครั้ง", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ไม่อยากเจอน้องสาวอีกแล้ว", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ไม่อยากเจอเธออีกแล้ว", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ไม่อยากเจอ Marko อีกแล้ว", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ไม่อยากเจอ Minh อีกแล้ว", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("ไม่อยากคุยกับ Minh อีกแล้ว", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("ไม่แน่ใจว่าอยากเจอ Ana อีกไหม", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ไม่อยากเจอพี่ชายอีกแล้ว", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ไม่อยากเจอคุณ Ana อีกแล้ว", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ไม่อยากพบพี่ชายอีกแล้ว", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ไม่อยากพบพี่ชายอีกแล้ว", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ไม่อยากพบกับน้องสาวอีกแล้ว", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ไม่อยากเจอกับพี่ชายอีกแล้ว", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ไม่อยากคุยกับพี่ชายอีกแล้ว", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ไม่อยากพบ Ana อีกแล้ว", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ไม่อยากพบ Ana อีกแล้ว", ["Marko"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["ขอบคุณ", "neutral", false],
      ["ขอบคุณมาก", "neutral", false],
      ["ขอบคุณมากเลย", "neutral", false],
      ["ไม่แน่ใจว่าอยากเจออีกไหม", "neutral", false],
      ["ไม่แน่ใจว่าอยากเจอ Ana อีกไหม", "neutral", false],
      ["อาจจะอยากเจออีกครั้ง", "neutral", false],
      ["อาจจะอยากเจอ Ana อีกครั้ง", "neutral", false],
      ["อยากเจออีกครั้งแต่ยังไม่แน่ใจ", "neutral", false],
      ["ไม่แน่ใจ แต่ อยากเจออีกครั้ง", "neutral", true],
      ["ไม่แน่ใจ แต่ อยากเจอ Ana อีกครั้ง", "neutral", true],
      ["ไม่แน่ใจว่าอยากคุยอีกไหม", "neutral", false],
      ["ไม่แน่ใจว่าอยากคุยอีกครั้งไหม", "neutral", false],
      ["ไม่แน่ใจว่าอยากคุยกันอีกครั้งไหม", "neutral", false],
      ["ไม่แน่ใจว่า อยากคุยอีกครั้ง ไหม", "neutral", false],
      ["อาจจะอยากคุยอีกครั้ง", "neutral", false],
      ["อาจจะอยากคุยกันอีกครั้ง", "neutral", false],
      ["อยากคุยอีกครั้งแต่ยังไม่แน่ใจ", "neutral", false],
      ["อยากคุยอีกครั้ง แต่ยังไม่แน่ใจ", "neutral", false],
      ["ไม่แน่ใจ แต่ อยากคุยอีกครั้ง", "neutral", true],
      ["ไม่แน่ใจ แต่ อยากพบอีกครั้ง", "neutral", true],
      ["อยากพบพี่ชายอีกครั้ง", "neutral", false],
      ["ไม่อยาก คุยอีกแล้ว", "neutral", false],
      ["กาแฟอร่อยมาก", "neutral", false],
      ["อาหารอร่อยมาก", "neutral", false],
      ["กับข้าวอร่อย", "neutral", false],
      ["หนังสนุกมาก", "neutral", false],
      ["หนังน่าเบื่อ", "neutral", false],
      ["เพลงดีมาก", "neutral", false],
      ["อากาศดีมาก", "neutral", false],
      ["อากาศดีมากเลย", "neutral", false],
      ["อากาศแย่มาก", "neutral", false],
      ["พนักงานใจดีมาก", "neutral", false],
      ["พนักงานไม่สุภาพ", "neutral", false],
      ["เจ้าหน้าที่ใจดีมาก", "neutral", false],
      ["เจ้าหน้าที่ไม่สุภาพ", "neutral", false],
      ["ร้านอาหารดีมาก", "neutral", false],
      ["ร้านอาหารแย่มาก", "neutral", false],
      ["เก้าอี้แข็งมาก", "neutral", false],
      ["ชอบกาแฟ", "neutral", false],
      ["ไม่ชอบกาแฟ", "neutral", false],
      ["ชอบฟังเพลง", "neutral", false],
      ["ชอบดูหนัง", "neutral", false],
      ["อยากดูหนังอีกครั้ง", "neutral", false],
      ["ไม่อยากเจอพี่ชายอีกแล้ว", "neutral", false],
      ["ไม่อยากเจอน้องสาวอีกแล้ว", "neutral", false],
      ["บทสนทนาไม่น่าเบื่อ", "neutral", false],
      ["รู้สึกไม่อึดอัด", "neutral", false],
      ["เขาไม่ได้หยาบคาย", "neutral", false],
      ["สถานการณ์ไม่แปลก", "neutral", false],
      ["การพบกันไม่แย่", "neutral", false],
      ["รู้สึกเหนื่อย", "neutral", false],
      ["หิวมาก", "neutral", false],
      ["พรุ่งนี้มีงาน", "neutral", false],
      ["เจอกันพรุ่งนี้", "neutral", false],
      ["กลับบ้านก่อนนะ", "neutral", false],
      ["กำลังกลับบ้าน", "neutral", false],
      ["วันนี้ฝนตก", "neutral", false],
      ["พรุ่งนี้มีงานอีก", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
