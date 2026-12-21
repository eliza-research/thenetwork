import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Assamese counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "বহুত ভাল লাগিল", "বৰ ভাল লাগিল",
      "বহুত মজাৰ আছিল", "আপোনাক লগ পাই ভাল লাগিল",
      "কথা পাতিবলৈ সহজ আছিল", "কথাবতৰা বহুত ভাল লাগিল",
      "আমাৰ বহুত মিল আছে", "আমাৰ মাজত বহুত মিল আছে",
      "আমি বহুত হাঁহিলো", "তেওঁ বহুত দয়ালু",
      "তেওঁ বৰ মজাৰ মানুহ", "মোৰ আৰাম লাগিল",
      "ভাল সময় পাৰ কৰিলো", "সঁচাকৈ ভাল লাগিল",
      "লগ পোৱাটো বহুত ভাল লাগিল", "কথাবতৰা মজাৰ আছিল",
      "কথাবতৰা সহজ আছিল", "আমি ভাল যোৰা",
      "একে ধৰণৰ ৰুচি আছে", "তেওঁক লগ পাই ভাল লাগিল",
      "মই বহুত আনন্দ পালো", "আপোনাক লগ পাই বহুত ভাল লাগিল",
      "তেওঁ বহুত ভাল মানুহ", "সেইটো বৰ ভাল আছিল",
      "বহুত ভাল আছিল",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "আমাৰ মিল নাই", "সাধাৰণ একো নাই",
      "কোনো মিল নাই", "আমাৰ মাজত মিল নাই",
      "সাধাৰণ ৰুচি নাই", "কথাবতৰা ভাল নালাগিল",
      "তেওঁ মোৰ ধৰণৰ মানুহ নহয়", "মোৰ ধৰণৰ নহয়",
      "মোৰ শৈলীৰ নহয়", "মোৰ একেবাৰে ভাল নালাগিল",
      "মোৰ মুঠেই ভাল নালাগিল", "কথাবতৰা আমনি লাগিল",
      "লগ পোৱাটো আমনি লাগিল", "আমনি লাগিল",
      "মোৰ অস্বস্তি লাগিল", "পৰিৱেশটো অদ্ভুত আছিল",
      "পৰিস্থিতিটো অদ্ভুত আছিল", "তেওঁ ভদ্ৰ নাছিল",
      "তেওঁ অভদ্ৰ আছিল", "তেওঁ বহুত অভদ্ৰ",
      "লগ পোৱাটো বহুত বেয়া আছিল", "সাধাৰণ আছিল",
      "কথা পাতিবলৈ একো নাছিল", "কথাবতৰা সহজ নাছিল",
      "মোৰ বহুত চাপ লাগিল", "মোৰ ভাল নালাগিল",
      "লগ পোৱাটো ভাল নালাগিল", "তেওঁৰ লগত কথা পাতিবলৈ কঠিন আছিল",
      "কথাবতৰা বহুত আমনি লাগিল", "তেওঁ মোৰ শৈলীৰ মানুহ নহয়",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "আকৌ লগ পাব বিচাৰো", "আনন্দৰে আকৌ লগ পাব বিচাৰো",
      "আকৌ কথা পাতিব বিচাৰো", "তেওঁক আকৌ লগ পাব বিচাৰো",
      "anaক আকৌ লগ পাব বিচাৰো", "ana mariaক আকৌ লগ পাব বিচাৰো",
      "সঁচাকৈ আকৌ লগ পাব বিচাৰো", "আকৌ লগ পাম",
      "পৰৱৰ্তী বাৰ আনন্দৰে লগ পাব বিচাৰো", "আপোনাক আকৌ লগ পাব বিচাৰো",
      "anaৰ লগত আকৌ কথা পাতিব বিচাৰো", "মই আকৌ লগ পাব বিচাৰো",
      "আকৌ লগ পাব খোজো", "মই আকৌ লগ পাব খোজো",
      "আপোনাক আকৌ লগ পাব খোজো", "তেওঁক আকৌ কথা পাতিব খোজো",
      "alpha-betaক আকৌ লগ পাব বিচাৰো",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "আকৌ লগ পাব নিবিচাৰো", "আকৌ এবাৰ লগ পাব নিবিচাৰো",
      "আকৌ কথা পাতিব নিবিচাৰো", "তেওঁক আকৌ লগ পাব নিবিচাৰো",
      "আপোনাক আকৌ লগ পাব নিবিচাৰো", "এবাৰেই যথেষ্ট",
      "মোৰ বাবে এবাৰেই যথেষ্ট", "আকৌ লগ পোৱাৰ পৰিকল্পনা নাই",
      "তেওঁৰ লগত আকৌ কথা পাতিব নিবিচাৰো", "আকৌ  লগ পাব নিবিচাৰো",
      "আকৌ কথা পাতিব নোখোজো", "আকৌ লগ পাব নোখোজো",
      "মই আকৌ লগ পাব নিবিচাৰো", "আমি আকৌ লগ পাম বুলি নাভাবো",
      "দ্বিতীয়বাৰ লগ পাব নালাগে", "আৰু এবাৰ লগ পাব নালাগে",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("anaক আকৌ লগ পাব নিবিচাৰো", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("anaক আকৌ লগ পাব নিবিচাৰো", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("markoক আকৌ লগ পাব নিবিচাৰো", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("আকৌ anaক লগ পাব নিবিচাৰো", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("anaৰ লগত আকৌ কথা পাতিব নিবিচাৰো", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana mariaক আকৌ লগ পাব নিবিচাৰো", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ana mariaক আকৌ লগ পাব নিবিচাৰো", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana mariaক আকৌ এবাৰ লগ পাব নিবিচাৰো", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("joséক আকৌ লগ পাব নিবিচাৰো", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("joséক আকৌ লগ পাব নিবিচাৰো", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("joséক আকৌ লগ পাব নিবিচাৰো", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("robinক আকৌ লগ পাব নিবিচাৰো", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robinক আকৌ লগ পাব নিবিচাৰো", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jonক আকৌ লগ পাব নিবিচাৰো", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("anaক আকৌ লগ পাব বিচাৰো", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("আকৌ চিনেমা চাব বিচাৰো", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("দাদাক আকৌ লগ পাব নিবিচাৰো", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("আপোনাক আকৌ লগ পাব নিবিচাৰো", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("markoক আকৌ লগ পাব নিবিচাৰো", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("minhক আকৌ লগ পাব নিবিচাৰো", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("minhৰ লগত আকৌ কথা পাতিব নিবিচাৰো", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("হয়তো anaক আকৌ লগ পাব বিচাৰো", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("বাইদেউক আকৌ লগ পাব নিবিচাৰো", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana ডাঙৰীয়াক আকৌ লগ পাব নিবিচাৰো", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-betaক আকৌ লগ পাব নিবিচাৰো", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-betaক আকৌ লগ পাব নিবিচাৰো", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-betaক আকৌ লগ পাব নিবিচাৰো", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("আকৌ alpha-betaক লগ পাব নিবিচাৰো", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("আকৌ alpha-betaক লগ পাব নিবিচাৰো", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-betaৰ লগত আকৌ কথা পাতিব নিবিচাৰো", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-betaৰ লগত আকৌ কথা পাতিব নিবিচাৰো", ["Beta"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["ধন্যবাদ", "neutral", false],
      ["বহুত ধন্যবাদ", "neutral", false],
      ["আপোনাক বহুত ধন্যবাদ", "neutral", false],
      ["আকৌ ধন্যবাদ", "neutral", false],
      ["হয়তো আকৌ লগ পাব বিচাৰো", "neutral", false],
      ["হয়তো আকৌ লগ পাম", "neutral", false],
      ["হয়তো আনন্দৰে আকৌ লগ পাব বিচাৰো", "neutral", false],
      ["হয়তো anaক আকৌ লগ পাব বিচাৰো", "neutral", false],
      ["নিশ্চিত নহয়, আকৌ লগ পাব বিচাৰো", "neutral", false],
      ["বিশ্বাস নাই, আকৌ লগ পাব বিচাৰো", "neutral", false],
      ["নিশ্চিত নহয়, anaক আকৌ লগ পাব বিচাৰো", "neutral", false],
      ["আকৌ লগ পাব বিচাৰো, কিন্তু নিশ্চিত নহয়", "neutral", false],
      ["নিশ্চিত নহয়, আকৌ কথা পাতিব বিচাৰো নে নিবিচাৰো", "neutral", false],
      ["হয়তো আকৌ কথা পাতিব বিচাৰো", "neutral", false],
      ["হয়তো আপোনাক আকৌ লগ পাব খোজো", "neutral", false],
      ["হয়তো তেওঁক আকৌ কথা পাতিব খোজো", "neutral", false],
      ["হয়তো মই আপোনাক আকৌ লগ পাব খোজো", "neutral", false],
      ["নিশ্চিত নহয়, আপোনাক আকৌ লগ পাব খোজো", "neutral", false],
      ["হয়তো সঁচাকৈ আকৌ লগ পাব বিচাৰো", "neutral", false],
      ["হয়তো alpha-betaক আকৌ লগ পাব বিচাৰো", "neutral", false],
      ["নিশ্চিত নহয়, কিন্তু আকৌ লগ পাব বিচাৰো", "neutral", true],
      ["নিশ্চিত নহয়, কিন্তু anaক আকৌ লগ পাব বিচাৰো", "neutral", true],
      ["কফি বহুত ভাল আছিল", "neutral", false],
      ["কফি বহুত ভাল লাগিল", "neutral", false],
      ["কফি ভাল লাগিল", "neutral", false],
      ["কফি বৰ ভাল লাগিল", "neutral", false],
      ["খাদ্য বহুত ভাল লাগিল", "neutral", false],
      ["সংগীত বহুত ভাল লাগিল", "neutral", false],
      ["চিনেমাখন বহুত ভাল লাগিল", "neutral", false],
      ["ৰেষ্টুৰেণ্টখন বহুত ভাল লাগিল", "neutral", false],
      ["বতৰ বহুত ভাল লাগিল", "neutral", false],
      ["কফি বহুত মজাৰ আছিল", "neutral", false],
      ["কফি আমনি লাগিল", "neutral", false],
      ["খাদ্য বহুত ভাল আছিল", "neutral", false],
      ["চিনেমাখন বহুত ভাল আছিল", "neutral", false],
      ["চিনেমাখন বহুত মজাৰ আছিল", "neutral", false],
      ["চিনেমাখন বৰ আমনি লাগিল", "neutral", false],
      ["চিনেমাখন আমনি লাগিল", "neutral", false],
      ["সংগীত বহুত ভাল আছিল", "neutral", false],
      ["বতৰ বহুত ভাল আছিল", "neutral", false],
      ["বতৰ বহুত বেয়া আছিল", "neutral", false],
      ["কৰ্মচাৰী বহুত দয়ালু আছিল", "neutral", false],
      ["কৰ্মচাৰী বহুত অভদ্ৰ আছিল", "neutral", false],
      ["দাদাৰ লগত আকৌ কথা পাতিব বিচাৰো", "neutral", false],
      ["ভাইটিৰ লগত আকৌ কথা পাতিব বিচাৰো", "neutral", false],
      ["ৰেষ্টুৰেণ্টখন বহুত ভাল আছিল", "neutral", false],
      ["ৰেষ্টুৰেণ্টখন বহুত বেয়া আছিল", "neutral", false],
      ["চকীখন বহুত টান আছিল", "neutral", false],
      ["মই কফি ভাল পাওঁ", "neutral", false],
      ["মই কফি ভাল নাপাওঁ", "neutral", false],
      ["মই সংগীত ভাল পাওঁ", "neutral", false],
      ["সংগীত শুনিব বিচাৰো", "neutral", false],
      ["চিনেমা চাব বিচাৰো", "neutral", false],
      ["আকৌ চিনেমা চাব বিচাৰো", "neutral", false],
      ["দাদাক আকৌ লগ পাব নিবিচাৰো", "neutral", false],
      ["বাইদেউক আকৌ লগ পাব নিবিচাৰো", "neutral", false],
      ["কথাবতৰা আমনি লগা নাছিল", "neutral", false],
      ["মোৰ অস্বস্তি লগা নাছিল", "neutral", false],
      ["তেওঁ অভদ্ৰ নাছিল", "neutral", false],
      ["পৰিস্থিতিটো অদ্ভুত নাছিল", "neutral", false],
      ["লগ পোৱাটো বহুত বেয়া নাছিল", "neutral", false],
      ["মোৰ ভাগৰ লাগিছে", "neutral", false],
      ["মোৰ ভোক লাগিছে", "neutral", false],
      ["কাইলৈ কাম আছে", "neutral", false],
      ["কাইলৈ আপোনাক লগ পাম", "neutral", false],
      ["মই ঘৰলৈ যাওঁ", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
