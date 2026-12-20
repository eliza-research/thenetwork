import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Romanian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "mi-a plăcut foarte mult", "întâlnirea a fost minunată",
      "întâlnirea a fost foarte plăcută", "conversația a fost interesantă",
      "a fost foarte plăcut", "a fost grozav",
      "ne-am înțeles foarte bine", "a fost chimie între noi",
      "e ușor să vorbești cu ea", "am râs mult",
      "am petrecut o seară minunată", "avem multe în comun",
      "ea este foarte drăguță", "el este foarte amuzant",
      "ea e foarte interesantă", "mi-a făcut plăcere să o cunosc",
      "încântată de cunoștință", "totul a mers bine",
      "a fost distractiv", "ne-am distrat mult",
      "mi-a plăcut întâlnirea", "seara a fost minunată",
      "el e foarte simpatic", "mă bucur că am cunoscut-o",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nu a fost chimie între noi", "n-a fost chimie",
      "nu ne-am înțeles", "nu ne-am potrivit",
      "nu avem nimic în comun", "puține în comun",
      "nu e tipul meu", "nu e pentru mine",
      "nu mi-a plăcut", "nu mi-a plăcut întâlnirea",
      "a fost plictisitor", "conversația a fost plictisitoare",
      "el e foarte plictisitor", "m-am simțit inconfortabil",
      "a fost inconfortabil", "m-am simțit stânjenită",
      "a fost stânjenitor", "el a fost foarte nepoliticos",
      "ea s-a purtat nepoliticos", "el a fost foarte rece",
      "întâlnirea a fost groaznică", "a fost groaznic",
      "ea e foarte ciudată", "a fost ciudat",
      "așa și așa", "nimic special",
      "totul a mers prost", "nu a fost deloc distractiv",
      "a fost foarte neplăcut", "nu a fost distractiv",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "vreau să ne întâlnim din nou", "vreau să ne mai întâlnim",
      "aș vrea să ne întâlnim din nou", "aș vrea să ne mai vedem",
      "hai să ne întâlnim din nou", "hai să ne mai vedem",
      "sper să ne întâlnim din nou", "ne vom întâlni din nou",
      "vreau să o mai văd", "vreau să mă întâlnesc cu ea din nou",
      "a fost grozav, vreau să ne întâlnim din nou",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("declines read as no again", () => {
    const decline = [
      "nu vreau să ne mai întâlnim", "nu vreau să ne întâlnim din nou",
      "nu mai vreau să ne întâlnim", "nu mai vreau să o văd",
      "nu vreau să-l mai văd", "o dată e de ajuns",
      "nu văd rostul să ne întâlnim din nou",
      "nu mai vreau să ne vedem",
      "nu vreau să mă mai întâlnesc cu ea",
      "nu vreau să mă întâlnesc cu el din nou",
      "nu aș vrea să ne mai vedem",
      "nu aș vrea să ne întâlnim din nou",
      "nu vreau să o văd din nou", "nu vreau să îl văd din nou",
      "nu aș vrea să o mai văd", "nu m-aș întâlni din nou cu ea",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("nu vreau să mă mai întâlnesc cu Maria", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("nu vreau să mă mai întâlnesc cu Maria", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("nu mai vreau să mă întâlnesc cu Andrei", ["Andrei"])).toBe(true);
    expect(againDeclineForCounterpart("nu vreau să mă întâlnesc cu Marie din nou", ["Marie"])).toBe(true);
    expect(againDeclineForCounterpart("nu vreau să mă mai întâlnesc cu Ștefan", ["Ștefan"])).toBe(true);
    expect(againDeclineForCounterpart("nu vreau să mă mai întâlnesc cu Renée", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("vreau să mă întâlnesc cu Maria din nou", ["Maria"])).toBe(false);
    expect(againDeclineForCounterpart("nu aș vrea să mă mai întâlnesc cu Maria", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("nu vreau să mă mai întâlnesc cu Mary Jane", ["Mary Jane"])).toBe(true);
    expect(againDeclineForCounterpart("nu vreau să mă mai întâlnesc cu Mary Jane", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("nu vreau să mă mai întâlnesc cu Mary Jane", ["Mary"])).toBe(false);
    expect(againDeclineForCounterpart("nu vreau să mă întâlnesc cu Mary Jane din nou", ["Mary Jane"])).toBe(true);
    expect(againDeclineForCounterpart("nu vreau să mă întâlnesc din nou cu Mary Jane", ["Mary Jane"])).toBe(true);
    expect(againDeclineForCounterpart("nu vreau să mă mai întâlnesc cu Ana Maria Popescu", ["Ana Maria Popescu"])).toBe(true);
    expect(againDeclineForCounterpart("nu vreau să mă mai întâlnesc cu Ana Maria Popescu", ["Jan"])).toBe(false);
    expect(againDeclineForCounterpart("nu vreau să mă mai întâlnesc cu Maria mâine", ["Maria"])).toBe(true);
    expect(feedbackOf("vreau să mă mai întâlnesc cu ea").again).toBe(true);
    expect(feedbackOf("aș vrea să ne mai vedem").again).toBe(true);
    expect(feedbackOf("vreau să o văd din nou").again).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["mulțumesc din nou", "neutral", false],
      ["mulțumesc", "neutral", false],
      ["mulțumesc mult", "neutral", false],
      ["din nou mulțumesc", "neutral", false],
      ["nu sunt sigură că vreau să ne întâlnim din nou", "neutral", false],
      ["nu știu dacă vreau să ne mai întâlnim", "neutral", false],
      ["nu a fost plictisitor", "neutral", false],
      ["conversația nu a fost plictisitoare", "neutral", false],
      ["el nu a fost nepoliticos", "neutral", false],
      ["nu a fost inconfortabil", "neutral", false],
      ["nu a fost stânjenitor", "neutral", false],
      ["filmul a fost foarte plictisitor", "neutral", false],
      ["mâncarea a fost minunată", "neutral", false],
      ["vremea a fost minunată", "neutral", false],
      ["chelnerul a fost foarte nepoliticos", "neutral", false],
      ["vreau să văd filmul din nou", "neutral", false],
      ["sunt foarte obosită", "neutral", false],
      ["vreau mai multă cafea", "neutral", false],
      ["el ajunge mâine", "neutral", false],
      ["nu știu", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["cina a fost minunată", "neutral", false],
      ["întâlnirea e mâine la șapte", "neutral", false],
      ["filmul a fost foarte interesant", "neutral", false],
      ["scaunul a fost inconfortabil", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
