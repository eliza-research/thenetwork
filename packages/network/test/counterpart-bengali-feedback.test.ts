import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Bengali counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "দেখা করে খুব ভালো লেগেছে", "সাক্ষাৎটা খুব ভালো ছিল",
      "কথাবার্তা খুব ভালো ছিল", "সন্ধ্যাটা খুব ভালো ছিল",
      "সাক্ষাৎটা মজার ছিল", "একসাথে ভালো সময় কেটেছে",
      "আমরা খুব হেসেছি", "খুব মজা হয়েছে",
      "আমাদের মধ্যে অনেক মিল আছে", "আমাদের মধ্যে ভালো বোঝাপড়া হয়েছে",
      "ওর সাথে কথা বলা সহজ", "তার সাথে কথা বলা সহজ ছিল",
      "সে খুব দয়ালু", "সে খুব বন্ধুসুলভ",
      "সে মজার", "ওর সাথে দেখা করে খুব খুশি হয়েছি",
      "আমি খুব স্বস্তি বোধ করেছি", "আমি স্বস্তি বোধ করেছি",
      "সবকিছু ভালো গেছে", "ওকে আমার খুব পছন্দ হয়েছে",
      "ওকে আমার পছন্দ", "সন্ধ্যাটা মজার ছিল",
      "সে খুব ভালো ছিল", "সাক্ষাৎটা খুব ভালো লেগেছে",
      "ওকে আমার খুব পছন্দ হ\u09dfেছে",
      "ওর সাথে কথা বলা খুব সহজ ছিল",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "আমাদের মধ্যে কোনো সংযোগ ছিল না", "আমাদের মধ্যে কোনো বোঝাপড়া ছিল না",
      "আমাদের মধ্যে কোনো মিল নেই", "আমাদের মধ্যে তেমন মিল নেই",
      "সে আমার টাইপের নয়", "দেখা করে ভালো লাগেনি",
      "ওকে আমার পছন্দ হয়নি", "সাক্ষাৎটা ভালো ছিল না",
      "সাক্ষাৎটা মজার ছিল না", "সাক্ষাৎটা বিরক্তিকর ছিল",
      "কথাবার্তা বিরক্তিকর ছিল", "আমি অস্বস্তি বোধ করেছি",
      "আমি খুব অস্বস্তি বোধ করেছি", "সে অভদ্র ছিল",
      "সে খুব অভদ্র", "সাক্ষাৎটা খুব খারাপ ছিল",
      "পরিবেশটা অদ্ভুত ছিল", "তেমন বিশেষ কিছু ছিল না",
      "আমাদের বোঝাপড়া হয়নি", "সে ভদ্র ছিল না",
      "সন্ধ্যাটা ভালো ছিল না", "কথাবার্তা ভালো ছিল না",
      "তাকে আমার পছন্দ নয়", "সে দয়ালু নয়",
      "সে বন্ধুসুলভ নয়", "সাক্ষাৎটা খুব বিরক্তিকর ছিল",
      "কথাবার্তাটা বিরক্তিকর ছিল", "পরিবেশটা খুব অদ্ভুত ছিল",
      "আমাদের মধ্যে কোনো মিল নেই, সে আমার টাইপের নয়",
      "আমি অস্বস্তি বোধ করেছি, পরিবেশটা অদ্ভুত ছিল",
      "কথাবার্তাটা খুব বিরক্তিকর ছিল", "সে খুব অভদ্র ছিল",
      "সন্ধ্যাটা খুব বিরক্তিকর ছিল", "সাক্ষাৎটা খুব ভালো ছিল না",
      "কথাবার্তা খুব ভালো ছিল না", "সন্ধ্যাটা খুব মজার ছিল না",
      "সে খুব দয়ালু নয়", "সে খুব বন্ধুসুলভ নয়",
      "সে খুব দয়ালু ছিল না", "সে দয়ালু ছিল না",
      "সে খুব মজার নয়", "সে মজার ছিল না",
      "সে খুব ভদ্র ছিল না", "সে ভদ্র নয়",
      "ওকে আমার খুব পছন্দ নয়", "ওকে আমার খুব পছন্দ হয়নি",
      "দেখা করে খুব ভালো লাগেনি", "সাক্ষাৎটা খুব ভালো লাগেনি",
      "ওর সাথে কথা বলা সহজ ছিল না",
      "ওর সাথে কথা বলা খুব সহজ ছিল না",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "আমি ওর সাথে আবার দেখা করতে চাই", "আমি তার সাথে আবার দেখা করতে চাই",
      "আমি আবার দেখা করতে চাই", "চলো আবার দেখা করি",
      "আমি Ana-র সাথে আবার দেখা করতে চাই", "আমি আবার Ana-র সাথে দেখা করতে চাই",
      "আমি এটা আবার করতে চাই", "আশা করি আমরা আবার দেখা করব",
      "সাক্ষাৎটা খুব ভালো ছিল, আমি ওর সাথে আবার দেখা করতে চাই",
      "আমি Marko-র সাথে আবার দেখা করতে চাই", "আমি Robin-এর সাথে আবার দেখা করতে চাই",
      "আমি আবার ওর সাথে দেখা করতে চাই", "আশা করি আবার দেখা করব",
      "আমি ওর সাথে দেখা করতে চাই", "আমি তার সঙ্গে দেখা করতে চাই",
      "হয়তো আমি ওর সঙ্গে আবার দেখা করতে চাই। আমি ওর সঙ্গে আবার দেখা করতে চাই",
      "হয়তো আমি ওর সঙ্গে আবার দেখা করতে চাই. আমি ওর সঙ্গে আবার দেখা করতে চাই",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "আমি ওর সাথে আবার দেখা করতে চাই না", "আমি তার সাথে আবার দেখা করতে চাই না",
      "আমি আবার দেখা করতে চাই না", "একবারই যথেষ্ট",
      "ওর সাথে আবার দেখা করার কোনো পরিকল্পনা নেই", "আমি এটা আবার করতে চাই না",
      "আমি  ওর  সাথে  আবার  দেখা  করতে  চাই  না", "আমি আবার ওর সাথে দেখা করতে চাই না",
      "তার সাথে আবার দেখা করার কোনো পরিকল্পনা নেই",
      "আমি ওর সাথে আবার দেখা করতে চাই না।", "আমি আবার তার সাথে দেখা করতে চাই না",
      "আমি  আবার  দেখা  করতে  চাই  না।", "একবারই যথেষ্ট।",
      "আমি ওর সঙ্গে আবার দেখা করতে চাই না",
      "আমি তার সঙ্গে আবার দেখা করতে চাই না।", "আমি আবার দেখা করতে চাই না।",
      "ওর সঙ্গে আবার দেখা করার কোনো পরিকল্পনা নেই",
      "আমি ওর সাথে দেখা করতে চাই না", "আমি তার সঙ্গে দেখা করতে চাই না",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("আমি Ana-র সাথে আবার দেখা করতে চাই না", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("আমি Ana-র সাথে আবার দেখা করতে চাই না", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("আমি Marko-র সাথে আবার দেখা করতে চাই না", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("আমি আবার Ana-র সাথে দেখা করতে চাই না", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("আমি Ana-র সঙ্গে আবার দেখা করতে চাই না", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("আমি Linh-এর সাথে আবার দেখা করতে চাই না", ["Linh"])).toBe(true);
    expect(againDeclineForCounterpart("আমি আবার Linh-এর সাথে দেখা করতে চাই না", ["Linh"])).toBe(true);
    expect(againDeclineForCounterpart("আমি Ana-র সাথে আবার দেখা করতে চাই না", ["Linh"])).toBe(false);
    expect(againDeclineForCounterpart("আমি José-র সাথে আবার দেখা করতে চাই না", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("আমি José-র সাথে আবার দেখা করতে চাই না", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("আমি Jose\u0301-র সাথে আবার দেখা করতে চাই না", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("আমি Robin-এর সাথে আবার দেখা করতে চাই না", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("আমি Robin-এর সাথে আবার দেখা করতে চাই না", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("আমি Jon-এর সাথে আবার দেখা করতে চাই না", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("আমি Ana-র সাথে আবার দেখা করতে চাই", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("আমি সিনেমা আবার দেখতে চাই না", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("আমি আমার ভাইয়ের সাথে আবার দেখা করতে চাই না", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("আমি ওর সাথে আবার দেখা করতে চাই না", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("আমি Marko-র সাথে আবার দেখা করতে চাই না", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("আমি Minh-এর সাথে আবার দেখা করতে চাই না", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("আমি আবার Minh-এর সাথে দেখা করতে চাই না", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("হয়তো আমি Ana-র সাথে আবার দেখা করতে চাই", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("আমি আমার বোনের সাথে আবার দেখা করতে চাই না", ["Ana"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["আবার ধন্যবাদ", "neutral", false],
      ["অনেক ধন্যবাদ", "neutral", false],
      ["ধন্যবাদ", "neutral", false],
      ["আমি নিশ্চিত নই যে আমি ওর সাথে আবার দেখা করতে চাই", "neutral", false],
      ["হয়তো আমি ওর সাথে আবার দেখা করতে চাই", "neutral", false],
      ["হয়তো আমি Ana-র সাথে আবার দেখা করতে চাই", "neutral", false],
      ["আমি নিশ্চিত নই যে আমি Ana-র সাথে আবার দেখা করতে চাই", "neutral", false],
      ["হয়তো আমি আবার Ana-র সাথে দেখা করতে চাই", "neutral", false],
      ["আমি Ana-র সাথে আবার দেখা করতে চাই, কিন্তু আমি নিশ্চিত নই", "neutral", false],
      ["আমি নিশ্চিত নই, কিন্তু আমি ওর সাথে আবার দেখা করতে চাই", "neutral", true],
      ["আমি নিশ্চিত নই, কিন্তু আমি Ana-র সাথে আবার দেখা করতে চাই", "neutral", true],
      ["আমার কফি পছন্দ", "neutral", false],
      ["আমার খাবার পছন্দ", "neutral", false],
      ["আমার গান পছন্দ", "neutral", false],
      ["আমার সিনেমা পছন্দ", "neutral", false],
      ["আমার কফি পছন্দ নয়", "neutral", false],
      ["কফি আমার পছন্দ", "neutral", false],
      ["গান আমার পছন্দ নয়", "neutral", false],
      ["কফি আমার খুব পছন্দ", "neutral", false],
      ["সাক্ষাৎটা বিরক্তিকর ছিল না", "neutral", false],
      ["কথাবার্তা বিরক্তিকর ছিল না", "neutral", false],
      ["সে অভদ্র ছিল না", "neutral", false],
      ["আমি অস্বস্তি বোধ করিনি", "neutral", false],
      ["সাক্ষাৎটা খারাপ ছিল না", "neutral", false],
      ["পরিবেশটা অদ্ভুত ছিল না", "neutral", false],
      ["সিনেমাটা বিরক্তিকর ছিল", "neutral", false],
      ["খাবারটা খুব ভালো ছিল", "neutral", false],
      ["আবহাওয়া ভালো ছিল", "neutral", false],
      ["কর্মীরা অভদ্র ছিল", "neutral", false],
      ["কর্মীরা দয়ালু ছিল", "neutral", false],
      ["আমি আবার সিনেমাটা দেখতে চাই", "neutral", false],
      ["আমি সিনেমা আবার দেখতে চাই না", "neutral", false],
      ["আমি ক্লান্ত", "neutral", false],
      ["আরেকটা কফি", "neutral", false],
      ["সে কাল আসছে", "neutral", false],
      ["আমি নিশ্চিত নই", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["সিনেমাটা খুব ভালো ছিল", "neutral", false],
      ["চেয়ারটা শক্ত ছিল", "neutral", false],
      ["it was great, অনেক ধন্যবাদ", "positive", false],
      ["কফিটা খুব ভালো ছিল", "neutral", false],
      ["আবহাওয়া খারাপ ছিল", "neutral", false],
      ["রেস্তোরাঁটা খুব ভালো ছিল", "neutral", false],
      ["সিনেমাটা অদ্ভুত ছিল", "neutral", false],
      ["গানটা বিরক্তিকর ছিল", "neutral", false],
      ["কথাবার্তাটা খুব বিরক্তিকর ছিল না", "neutral", false],
      ["সাক্ষাৎটা খুব বিরক্তিকর ছিল না", "neutral", false],
      ["পরিবেশটা খুব অদ্ভুত ছিল না", "neutral", false],
      ["সাক্ষাৎটা খুব খারাপ ছিল না", "neutral", false],
      ["সে খুব অভদ্র ছিল না", "neutral", false],
      ["কথাবার্তা খুব বিরক্তিকর ছিল না", "neutral", false],
      ["সন্ধ্যাটা খুব বিরক্তিকর ছিল না", "neutral", false],
      ["সে অভদ্র নয়", "neutral", false],
      ["সে খুব অভদ্র নয়", "neutral", false],
      ["আমি খুব অস্বস্তি বোধ করিনি", "neutral", false],
      ["সিনেমাটা খুব বিরক্তিকর ছিল না", "neutral", false],
      ["কর্মীরা খুব অভদ্র ছিল না", "neutral", false],
      ["খাবারটা খুব খারাপ ছিল না", "neutral", false],
      ["আমার কফি খুব পছন্দ নয়", "neutral", false],
      ["কফি আমার খুব পছন্দ নয়", "neutral", false],
      ["সাক্ষাৎটা খুব বিরক্তিকর ছিল না, কিন্তু সে খুব দয়ালু", "positive", false],
      ["হয়তো আমি এটা আবার করতে চাই", "neutral", false],
      ["আমি এটা আবার করতে চাই, তবে আমি নিশ্চিত নই", "neutral", false],
      ["আমি ওর সাথে দেখা করতে চাই না", "neutral", false],
      ["হয়তো আমি ওর সাথে দেখা করতে চাই", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
