import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Sinhala counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "ගොඩක් හොඳ වුණා", "ගොඩක් හොඳට ගියා",
      "ගොඩක් විනෝදජනක වුණා", "ඔබව හමුවීම සතුටක්",
      "කතා කරන්න ලේසි වුණා", "කතාබහ ගොඩක් හොඳ වුණා",
      "අපි හොඳින් ගැලපුණා", "අපට පොදු දේවල් ගොඩක් තියෙනවා",
      "අපි ගොඩක් හිනා වුණා", "එයා ගොඩක් කරුණාවන්තයි",
      "එයා විනෝදජනක කෙනෙක්", "මට පහසු දැනුණා",
      "කාලය ඉක්මනට ගියා", "හොඳ කාලයක් ගත කළා",
      "හමුවීම ගොඩක් හොඳ වුණා", "කතාබහ විනෝදජනක වුණා",
      "කතාබහ පහසු වුණා", "අපි හොඳ ජෝඩුවක්",
      "සමාන රුචිකත්වයන් තියෙනවා", "එයාව හමුවීම සතුටක්",
      "මම ගොඩක් සතුටු වුණා", "ඔබව හමුවීම ගොඩක් සතුටක්",
      "එයා ගොඩක් හොඳ කෙනෙක්", "ඒක විශිෂ්ට වුණා",
      "හොඳින් කාලය ගත කළා",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "අපි ගැලපුණේ නැහැ", "පොදු කිසිවක් නැහැ",
      "ගැලපීමක් නැහැ", "අපි අතර ගැලපීමක් නැහැ",
      "පොදු රුචිකත්වයන් නැහැ", "කතාබහ හොඳ වුණේ නැහැ",
      "එයා මගේ වර්ගයේ කෙනෙක් නෙවෙයි", "මගේ වර්ගය නෙවෙයි",
      "මගේ ශෛලිය නෙවෙයි", "මට කොහෙත්ම කැමති වුණේ නැහැ",
      "මට කිසිසේත්ම කැමති නැහැ", "කතාබහ කම්මැලි වුණා",
      "හමුවීම කම්මැලි වුණා", "කම්මැලි වුණා",
      "මට අපහසු දැනුණා", "වාතාවරණය අමුතු වුණා",
      "තත්ත්වය අමුතු වුණා", "එයා ශිෂ්ට වුණේ නැහැ",
      "එයා අශිෂ්ටයි", "එයා ගොඩක් අශිෂ්ටයි",
      "හමුවීම ගොඩක් නරක වුණා", "සාමාන්‍ය වුණා",
      "කතා කරන්න කිසිවක් තිබුණේ නැහැ", "කතාබහ පහසු වුණේ නැහැ",
      "මට ආතතියක් දැනුණා", "මට කැමති වුණේ නැහැ",
      "හමුවීම හොඳ වුණේ නැහැ", "එයා එක්ක කතා කරන්න අමාරු වුණා",
      "කතාබහ ගොඩක් කම්මැලි වුණා", "එයා මගේ ශෛලියේ කෙනෙක් නෙවෙයි",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "නැවත හමුවෙන්න කැමතියි", "සතුටින් නැවත හමුවෙන්න කැමතියි",
      "නැවත කතා කරන්න කැමතියි", "එයාව නැවත හමුවෙන්න කැමතියි",
      "ana ව නැවත හමුවෙන්න කැමතියි", "ana maria ව නැවත හමුවෙන්න කැමතියි",
      "ඇත්තටම නැවත හමුවෙන්න කැමතියි", "නැවත හමුවෙමු",
      "ඊළඟ වතාවේ සතුටින් හමුවෙන්න කැමතියි", "ඔබව නැවත හමුවෙන්න කැමතියි",
      "ana එක්ක නැවත කතා කරන්න කැමතියි", "මම නැවත හමුවෙන්න කැමතියි",
      "නැවත හමුවෙන්න ඕනේ", "මට නැවත හමුවෙන්න ඕනේ",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "නැවත හමුවෙන්න කැමති නැහැ", "නැවතත් හමුවෙන්න කැමති නැහැ",
      "නැවත කතා කරන්න කැමති නැහැ", "එයාව නැවත හමුවෙන්න කැමති නැහැ",
      "ඔබව නැවත හමුවෙන්න කැමති නැහැ", "එක වතාවක් ඇති",
      "මට එක වතාවක් ඇති", "නැවත හමුවීමේ සැලසුමක් නැහැ",
      "එයා එක්ක නැවත කතා කරන්න කැමති නැහැ", "නැවත  හමුවෙන්න කැමති නැහැ",
      "නැවත කතා කරන්න ඕනේ නැහැ", "නැවත හමුවෙන්න ඕනේ නැහැ",
      "මම නැවත හමුවෙන්න කැමති නැහැ", "අපි නැවත හමුවෙයි කියලා හිතන්නේ නැහැ",
      "දෙවැනි හමුවීමක් ඕනේ නැහැ", "තවත් හමුවීමක් ඕනේ නැහැ",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ana ව නැවත හමුවෙන්න කැමති නැහැ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana ව නැවත හමුවෙන්න කැමති නැහැ", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("marko ව නැවත හමුවෙන්න කැමති නැහැ", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("නැවත ana ව හමුවෙන්න කැමති නැහැ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana එක්ක නැවත කතා කරන්න කැමති නැහැ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria ව නැවත හමුවෙන්න කැමති නැහැ", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ana maria ව නැවත හමුවෙන්න කැමති නැහැ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana maria ව නැවතත් හමුවෙන්න කැමති නැහැ", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("josé ව නැවත හමුවෙන්න කැමති නැහැ", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("josé ව නැවත හමුවෙන්න කැමති නැහැ", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("josé ව නැවත හමුවෙන්න කැමති නැහැ", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("robin ව නැවත හමුවෙන්න කැමති නැහැ", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robin ව නැවත හමුවෙන්න කැමති නැහැ", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jon ව නැවත හමුවෙන්න කැමති නැහැ", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ana ව නැවත හමුවෙන්න කැමතියි", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("නැවත චිත්‍රපටය බලන්න කැමතියි", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("අයියා ව නැවත හමුවෙන්න කැමති නැහැ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ඔබව නැවත හමුවෙන්න කැමති නැහැ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("marko ව නැවත හමුවෙන්න කැමති නැහැ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("minh ව නැවත හමුවෙන්න කැමති නැහැ", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("minh එක්ක නැවත කතා කරන්න කැමති නැහැ", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("සමහරවිට ana ව නැවත හමුවෙන්න කැමතියි", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("අක්කා ව නැවත හමුවෙන්න කැමති නැහැ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana මහත්මයා ව නැවත හමුවෙන්න කැමති නැහැ", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["ස්තුතියි", "neutral", false],
      ["ගොඩක් ස්තුතියි", "neutral", false],
      ["ඔබට ගොඩක් ස්තුතියි", "neutral", false],
      ["නැවත ස්තුතියි", "neutral", false],
      ["සමහරවිට නැවත හමුවෙන්න කැමතියි", "neutral", false],
      ["සමහරවිට නැවත හමුවෙමු", "neutral", false],
      ["සමහරවිට සතුටින් නැවත හමුවෙන්න කැමතියි", "neutral", false],
      ["සමහරවිට ana ව නැවත හමුවෙන්න කැමතියි", "neutral", false],
      ["විශ්වාස නැහැ, නැවත හමුවෙන්න කැමතියි", "neutral", false],
      ["විශ්වාස නැහැ නැවත හමුවෙන්න කැමතියි", "neutral", false],
      ["විශ්වාස නැහැ, ana ව නැවත හමුවෙන්න කැමතියි", "neutral", false],
      ["නැවත හමුවෙන්න කැමතියි, එහෙත් විශ්වාස නැහැ", "neutral", false],
      ["විශ්වාස නැහැ, නැවත කතා කරන්න කැමතිද නැද්ද", "neutral", false],
      ["සමහරවිට නැවත කතා කරන්න කැමතියි", "neutral", false],
      ["විශ්වාස නැහැ, එහෙත් නැවත හමුවෙන්න කැමතියි", "neutral", true],
      ["විශ්වාස නැහැ, එහෙත් ana ව නැවත හමුවෙන්න කැමතියි", "neutral", true],
      ["කෝපි ගොඩක් හොඳ වුණා", "neutral", false],
      ["කෑම ගොඩක් හොඳ වුණා", "neutral", false],
      ["චිත්‍රපටය ගොඩක් හොඳ වුණා", "neutral", false],
      ["චිත්‍රපටය ගොඩක් විනෝදජනක වුණා", "neutral", false],
      ["චිත්‍රපටය හරිම කම්මැලි වුණා", "neutral", false],
      ["චිත්‍රපටය කම්මැලි වුණා", "neutral", false],
      ["සංගීතය ගොඩක් හොඳ වුණා", "neutral", false],
      ["කාලගුණය ගොඩක් හොඳ වුණා", "neutral", false],
      ["කාලගුණය ගොඩක් නරක වුණා", "neutral", false],
      ["සේවකයෝ ගොඩක් කරුණාවන්ත වුණා", "neutral", false],
      ["සේවකයෝ ගොඩක් අශිෂ්ට වුණා", "neutral", false],
      ["අයියා එක්ක නැවත කතා කරන්න කැමතියි", "neutral", false],
      ["මල්ලි එක්ක නැවත කතා කරන්න කැමතියි", "neutral", false],
      ["අවන්හල ගොඩක් හොඳ වුණා", "neutral", false],
      ["අවන්හල ගොඩක් නරක වුණා", "neutral", false],
      ["පුටුව ගොඩක් තද වුණා", "neutral", false],
      ["මම කෝපි වලට කැමතියි", "neutral", false],
      ["මම කෝපි වලට කැමති නැහැ", "neutral", false],
      ["මම සංගීතයට කැමතියි", "neutral", false],
      ["සංගීතය අහන්න කැමතියි", "neutral", false],
      ["චිත්‍රපටය බලන්න කැමතියි", "neutral", false],
      ["නැවත චිත්‍රපටය බලන්න කැමතියි", "neutral", false],
      ["අයියා ව නැවත හමුවෙන්න කැමති නැහැ", "neutral", false],
      ["අක්කා ව නැවත හමුවෙන්න කැමති නැහැ", "neutral", false],
      ["කතාබහ කම්මැලි වුණේ නැහැ", "neutral", false],
      ["මට අපහසු දැනුණේ නැහැ", "neutral", false],
      ["එයා අශිෂ්ට වුණේ නැහැ", "neutral", false],
      ["තත්ත්වය අමුතු වුණේ නැහැ", "neutral", false],
      ["හමුවීම ගොඩක් නරක වුණේ නැහැ", "neutral", false],
      ["මට මහන්සියි", "neutral", false],
      ["මට බඩගිනියි", "neutral", false],
      ["හෙට වැඩ තියෙනවා", "neutral", false],
      ["හෙට ඔබව හමුවෙනවා", "neutral", false],
      ["මම ගෙදර යනවා", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
