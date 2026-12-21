import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Odia counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "ବହୁତ ଭଲ ଲାଗିଲା", "ସତରେ ଭଲ ଲାଗିଲା",
      "ବହୁତ ମଜା ଥିଲା", "ଆପଣଙ୍କୁ ଭେଟି ଭଲ ଲାଗିଲା",
      "କଥା ହେବା ସହଜ ଥିଲା", "କଥାବାର୍ତ୍ତା ବହୁତ ଭଲ ଲାଗିଲା",
      "ଆମର ବହୁତ ମେଳ ଅଛି", "ଆମ ମଧ୍ୟରେ ବହୁତ ମେଳ ଅଛି",
      "ଆମେ ବହୁତ ହସିଲୁ", "ସେ ବହୁତ ଦୟାଳୁ",
      "ସେ ବହୁତ ମଜାଳିଆ ଲୋକ", "ମୋତେ ଆରାମ ଲାଗିଲା",
      "ଭଲ ସମୟ କଟିଲା", "ଭେଟ ବହୁତ ଭଲ ଲାଗିଲା",
      "କଥାବାର୍ତ୍ତା ମଜାଦାର ଥିଲା", "କଥାବାର୍ତ୍ତା ସହଜ ଥିଲା",
      "ଆମେ ଭଲ ଯୋଡ଼ି", "ଏକା ପ୍ରକାର ରୁଚି ଅଛି",
      "ତାଙ୍କୁ ଭେଟି ଭଲ ଲାଗିଲା", "ମୁଁ ବହୁତ ଖୁସି ହେଲି",
      "ଆପଣଙ୍କୁ ଭେଟି ବହୁତ ଭଲ ଲାଗିଲା", "ସେ ବହୁତ ଭଲ ଲୋକ",
      "ସେଇଟା ବହୁତ ଭଲ ଥିଲା", "ବହୁତ ଭଲ ଥିଲା",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ଆମର ମେଳ ନାହିଁ", "ସାଧାରଣ କିଛି ନାହିଁ",
      "କୌଣସି ମେଳ ନାହିଁ", "ଆମ ମଧ୍ୟରେ ମେଳ ନାହିଁ",
      "ସାଧାରଣ ରୁଚି ନାହିଁ", "କଥାବାର୍ତ୍ତା ଭଲ ଲାଗିଲା ନାହିଁ",
      "ସେ ମୋ ପ୍ରକାରର ଲୋକ ନୁହଁନ୍ତି", "ମୋ ପ୍ରକାରର ନୁହେଁ",
      "ମୋ ଶୈଳୀର ନୁହେଁ", "ମୋତେ ଜମା ଭଲ ଲାଗିଲା ନାହିଁ",
      "ମୋତେ ବିଲକୁଲ ଭଲ ଲାଗିଲା ନାହିଁ", "କଥାବାର୍ତ୍ତା ବିରକ୍ତିକର ଥିଲା",
      "ଭେଟ ବିରକ୍ତିକର ଥିଲା", "ବିରକ୍ତି ଲାଗିଲା",
      "ମୋତେ ଅସ୍ୱସ୍ତି ଲାଗିଲା", "ପରିବେଶ ଅଜବ ଥିଲା",
      "ପରିସ୍ଥିତି ଅଜବ ଥିଲା", "ସେ ଭଦ୍ର ନଥିଲେ",
      "ସେ ଅଭଦ୍ର ଥିଲେ", "ସେ ବହୁତ ଅଭଦ୍ର",
      "ଭେଟ ବହୁତ ଖରାପ ଥିଲା", "ସାଧାରଣ ଥିଲା",
      "କଥା ହେବାକୁ କିଛି ନଥିଲା", "କଥାବାର୍ତ୍ତା ସହଜ ନଥିଲା",
      "ମୋତେ ବହୁତ ଚାପ ଲାଗିଲା", "ମୋତେ ଭଲ ଲାଗିଲା ନାହିଁ",
      "ଭେଟ ଭଲ ଲାଗିଲା ନାହିଁ", "ତାଙ୍କ ସହ କଥା ହେବା କଷ୍ଟ ଥିଲା",
      "କଥାବାର୍ତ୍ତା ବହୁତ ବିରକ୍ତିକର ଥିଲା", "ସେ ମୋ ଶୈଳୀର ଲୋକ ନୁହଁନ୍ତି",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", "ଖୁସିରେ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି",
      "ପୁଣି କଥା ହେବାକୁ ଚାହୁଁଛି", "ତାଙ୍କୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି",
      "anaକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", "ana mariaକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି",
      "ସତରେ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", "ପୁଣି ଭେଟିବା",
      "ଆସନ୍ତା ଥର ଖୁସିରେ ଭେଟିବାକୁ ଚାହୁଁଛି", "ଆପଣଙ୍କୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି",
      "anaଙ୍କ ସହ ପୁଣି କଥା ହେବାକୁ ଚାହୁଁଛି", "ମୁଁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି",
      "ଆଉ ଥରେ ଭେଟିବାକୁ ଚାହୁଁଛି", "ମୁଁ ଆଉ ଥରେ ଭେଟିବାକୁ ଚାହୁଁଛି",
      "ଆପଣଙ୍କୁ ଆଉ ଥରେ ଭେଟିବାକୁ ଚାହୁଁଛି", "ତାଙ୍କୁ ପୁଣି କଥା ହେବାକୁ ଚାହୁଁଛି",
      "alpha-betaକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି",
      "anaକୁ ଆଉ ଥରେ ଭେଟିବାକୁ ଚାହୁଁଛି",
      "anaଙ୍କ ସହ ଆଉ ଥରେ କଥା ହେବାକୁ ଚାହୁଁଛି",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", "ଆଉ ଥରେ ଭେଟିବାକୁ ଚାହୁଁନାହିଁ",
      "ପୁଣି କଥା ହେବାକୁ ଚାହୁଁନାହିଁ", "ତାଙ୍କୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ",
      "ଆପଣଙ୍କୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", "ଥରେ ଯଥେଷ୍ଟ",
      "ମୋ ପାଇଁ ଥରେ ଯଥେଷ୍ଟ", "ପୁଣି ଭେଟିବାର ଯୋଜନା ନାହିଁ",
      "ତାଙ୍କ ସହ ପୁଣି କଥା ହେବାକୁ ଚାହୁଁନାହିଁ", "ପୁଣି  ଭେଟିବାକୁ ଚାହୁଁନାହିଁ",
      "ପୁଣି କଥା ହେବାକୁ ଇଚ୍ଛା ନାହିଁ", "ପୁଣି ଭେଟିବାକୁ ଇଚ୍ଛା ନାହିଁ",
      "ମୁଁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", "ଆମେ ପୁଣି ଭେଟିବା ବୋଲି ଭାବୁନାହିଁ",
      "ଦ୍ୱିତୀୟ ଥର ଭେଟିବା ଦରକାର ନାହିଁ", "ଆଉ ଥରେ ଭେଟିବା ଦରକାର ନାହିଁ",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("anaକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("anaକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("markoକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ପୁଣି anaକୁ ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("anaଙ୍କ ସହ ପୁଣି କଥା ହେବାକୁ ଚାହୁଁନାହିଁ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana mariaକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ana mariaକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana mariaକୁ ଆଉ ଥରେ ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("joséକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("joséକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("joséକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("robinକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robinକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jonକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("anaକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ପୁଣି ଫିଲ୍ମ ଦେଖିବାକୁ ଚାହୁଁଛି", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ଭାଇକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ଆପଣଙ୍କୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("markoକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("minhକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("minhଙ୍କ ସହ ପୁଣି କଥା ହେବାକୁ ଚାହୁଁନାହିଁ", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("ହୁଏତ anaକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ଭଉଣୀକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana ବାବୁଙ୍କୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-betaକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-betaକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-betaକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("ପୁଣି alpha-betaକୁ ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ପୁଣି alpha-betaକୁ ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("alpha-betaଙ୍କ ସହ ପୁଣି କଥା ହେବାକୁ ଚାହୁଁନାହିଁ", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("alpha-betaଙ୍କ ସହ ପୁଣି କଥା ହେବାକୁ ଚାହୁଁନାହିଁ", ["Beta"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["ଧନ୍ୟବାଦ", "neutral", false],
      ["ବହୁତ ଧନ୍ୟବାଦ", "neutral", false],
      ["ଆପଣଙ୍କୁ ବହୁତ ଧନ୍ୟବାଦ", "neutral", false],
      ["ପୁଣି ଧନ୍ୟବାଦ", "neutral", false],
      ["ହୁଏତ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ହୁଏତ ପୁଣି ଭେଟିବା", "neutral", false],
      ["ହୁଏତ ଖୁସିରେ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ହୁଏତ anaକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ନିଶ୍ଚିତ ନୁହେଁ, ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ବିଶ୍ୱାସ ନାହିଁ, ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ନିଶ୍ଚିତ ନୁହେଁ, anaକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି, କିନ୍ତୁ ନିଶ୍ଚିତ ନୁହେଁ", "neutral", false],
      ["ନିଶ୍ଚିତ ନୁହେଁ, ପୁଣି କଥା ହେବାକୁ ଚାହୁଁଛି କି ଚାହୁଁନାହିଁ", "neutral", false],
      ["ହୁଏତ ପୁଣି କଥା ହେବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ହୁଏତ ଆପଣଙ୍କୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ହୁଏତ ତାଙ୍କୁ ପୁଣି କଥା ହେବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ହୁଏତ ମୁଁ ଆପଣଙ୍କୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ନିଶ୍ଚିତ ନୁହେଁ, ଆପଣଙ୍କୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ହୁଏତ ସତରେ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ହୁଏତ alpha-betaକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ନିଶ୍ଚିତ ନୁହେଁ, କିନ୍ତୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", "neutral", true],
      ["ନିଶ୍ଚିତ ନୁହେଁ, କିନ୍ତୁ anaକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁଛି", "neutral", true],
      ["କଫି ବହୁତ ଭଲ ଥିଲା", "neutral", false],
      ["କଫି ବହୁତ ଭଲ ଲାଗିଲା", "neutral", false],
      ["କଫି ଭଲ ଲାଗିଲା", "neutral", false],
      ["ଖାଦ୍ୟ ବହୁତ ଭଲ ଲାଗିଲା", "neutral", false],
      ["ସଙ୍ଗୀତ ବହୁତ ଭଲ ଲାଗିଲା", "neutral", false],
      ["ଫିଲ୍ମଟି ବହୁତ ଭଲ ଲାଗିଲା", "neutral", false],
      ["ରେଷ୍ଟୁରାଣ୍ଟ ବହୁତ ଭଲ ଲାଗିଲା", "neutral", false],
      ["ପାଗ ବହୁତ ଭଲ ଲାଗିଲା", "neutral", false],
      ["କଫି ବହୁତ ମଜାଦାର ଥିଲା", "neutral", false],
      ["କଫି ବିରକ୍ତିକର ଥିଲା", "neutral", false],
      ["ଖାଦ୍ୟ ବହୁତ ଭଲ ଥିଲା", "neutral", false],
      ["ଫିଲ୍ମଟି ବହୁତ ଭଲ ଥିଲା", "neutral", false],
      ["ଫିଲ୍ମଟି ବହୁତ ମଜାଦାର ଥିଲା", "neutral", false],
      ["ଫିଲ୍ମଟି ବହୁତ ବିରକ୍ତିକର ଥିଲା", "neutral", false],
      ["ଫିଲ୍ମଟି ବିରକ୍ତିକର ଥିଲା", "neutral", false],
      ["ସଙ୍ଗୀତ ବହୁତ ଭଲ ଥିଲା", "neutral", false],
      ["ପାଗ ବହୁତ ଭଲ ଥିଲା", "neutral", false],
      ["ପାଗ ବହୁତ ଖରାପ ଥିଲା", "neutral", false],
      ["କର୍ମଚାରୀ ବହୁତ ଦୟାଳୁ ଥିଲେ", "neutral", false],
      ["କର୍ମଚାରୀ ବହୁତ ଅଭଦ୍ର ଥିଲେ", "neutral", false],
      ["ଭାଇଙ୍କ ସହ ପୁଣି କଥା ହେବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ଭଉଣୀଙ୍କ ସହ ପୁଣି କଥା ହେବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ଭାଇଙ୍କ ସହ ଆଉ ଥରେ କଥା ହେବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ଭାଇଙ୍କ ସହ ପୁଣି ଥରେ କଥା ହେବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ଭଉଣୀଙ୍କ ସହ ଆଉ ଥରେ କଥା ହେବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ଭଉଣୀଙ୍କ ସହ ପୁଣି ଥରେ କଥା ହେବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ଭାଇକୁ ଆଉ ଥରେ ଭେଟିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ଭାଇକୁ ପୁଣି ଥରେ ଭେଟିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ଭଉଣୀକୁ ଆଉ ଥରେ ଭେଟିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ଭଉଣୀକୁ ପୁଣି ଥରେ ଭେଟିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ରେଷ୍ଟୁରାଣ୍ଟ ବହୁତ ଭଲ ଥିଲା", "neutral", false],
      ["ରେଷ୍ଟୁରାଣ୍ଟ ବହୁତ ଖରାପ ଥିଲା", "neutral", false],
      ["ଚେୟାରଟି ବହୁତ ଶକ୍ତ ଥିଲା", "neutral", false],
      ["ମୁଁ କଫି ଭଲ ପାଏ", "neutral", false],
      ["ମୁଁ କଫି ଭଲ ପାଏ ନାହିଁ", "neutral", false],
      ["ମୁଁ ସଙ୍ଗୀତ ଭଲ ପାଏ", "neutral", false],
      ["ସଙ୍ଗୀତ ଶୁଣିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ଫିଲ୍ମ ଦେଖିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ପୁଣି ଫିଲ୍ମ ଦେଖିବାକୁ ଚାହୁଁଛି", "neutral", false],
      ["ଭାଇକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", "neutral", false],
      ["ଭଉଣୀକୁ ପୁଣି ଭେଟିବାକୁ ଚାହୁଁନାହିଁ", "neutral", false],
      ["କଥାବାର୍ତ୍ତା ବିରକ୍ତିକର ନଥିଲା", "neutral", false],
      ["ମୋତେ ଅସ୍ୱସ୍ତି ଲାଗିଲା ନାହିଁ", "neutral", false],
      ["ସେ ଅଭଦ୍ର ନଥିଲେ", "neutral", false],
      ["ପରିସ୍ଥିତି ଅଜବ ନଥିଲା", "neutral", false],
      ["ଭେଟ ବହୁତ ଖରାପ ନଥିଲା", "neutral", false],
      ["ମୋତେ ଥକା ଲାଗୁଛି", "neutral", false],
      ["ମୋତେ ଭୋକ ଲାଗୁଛି", "neutral", false],
      ["କାଲି କାମ ଅଛି", "neutral", false],
      ["କାଲି ଆପଣଙ୍କୁ ଭେଟିବି", "neutral", false],
      ["ମୁଁ ଘରକୁ ଯାଉଛି", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
