import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Norwegian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "jeg likte henne veldig godt", "møtet var fantastisk",
      "møtet var veldig hyggelig", "samtalen var interessant",
      "det var veldig hyggelig", "han er veldig søt",
      "vi hadde god kjemi", "vi klikket godt",
      "lett å snakke med", "vi lo mye",
      "jeg hadde det veldig morsomt", "vi har mye til felles",
      "hun er søt", "hun er veldig morsom",
      "han er interessant", "hyggelig å møte henne",
      "det gikk veldig bra", "vi hadde det hyggelig",
      "jeg nøt møtet", "kvelden var fin",
      "hun er sympatisk", "de er søte",
      "møtene var fantastiske", "samtalene var interessante",
      "hun var søt", "han var veldig morsom", "han var hyggelig",
      "de var søte", "jeg likte henne godt", "jeg likte ham godt",
      "vi hadde kjemi", "det gikk bra",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "det var ingen kjemi", "ingen kjemi",
      "vi klikket ikke", "vi har ingenting til felles",
      "ikke mye til felles", "ikke min type",
      "ikke noe for meg", "jeg likte ham ikke",
      "jeg nøt det ikke", "møtet var kjedelig",
      "samtalen var kjedelig", "han var veldig kjedelig",
      "det føltes kleint", "det var ubehagelig",
      "det var kleint", "han var uhøflig",
      "han oppførte seg uhøflig", "han var kald",
      "møtet var forferdelig", "det var forferdelig",
      "han var rar", "merkelig stemning",
      "det var greit", "ikke noe spesielt",
      "det gikk helt galt", "det var ikke morsomt",
      "ubehagelig opplevelse", "jeg kjedet meg",
      "vi passet ikke sammen", "vi klikket aldri",
      "vi klikket overhodet ikke", "vi klikket absolutt ikke",
      "vi passet aldri sammen", "vi hadde aldri god kjemi",
      "det var veldig kleint", "det var kjedelig",
      "vi klikket slett ikke", "vi klikket egentlig ikke",
      "vi passet slett ikke sammen", "vi passet egentlig ikke sammen",
      "vi hadde slett ikke god kjemi", "vi hadde egentlig ikke god kjemi",
      "jeg likte henne egentlig ikke", "jeg likte egentlig ikke henne",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "jeg vil gjerne møtes igjen", "jeg vil gjerne møte ham igjen",
      "jeg vil gjerne se henne igjen", "la oss møtes igjen",
      "jeg håper vi møtes igjen", "jeg håper, at vi møtes igjen",
      "jeg vil gjerne møte Maria igjen",
      "jeg kunne tenke meg å møtes igjen",
      "jeg vil veldig gjerne se ham igjen",
      "jeg vil gjerne gjøre det igjen",
      "møtet var fantastisk, jeg vil gjerne møtes igjen",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "jeg vil ikke møtes igjen", "jeg vil ikke møte ham igjen",
      "jeg vil ikke se henne igjen",
      "jeg har ikke lyst til å møtes igjen",
      "én gang er nok", "det er ingen grunn til å møtes igjen",
      "jeg vil ikke møte dem igjen",
      "jeg  vil  ikke  møtes  igjen",
      "vi skal ikke møtes igjen",
      "jeg ønsker ikke å møtes igjen",
      "jeg ønsker ikke å møte ham igjen",
      "jeg ønsker ikke å se henne igjen",
      "jeg ønsker ikke å møte hende igjen",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("jeg vil ikke møte Maria igjen", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("jeg vil ikke møte Maria igjen", ["Jonas"])).toBe(false);
    expect(againDeclineForCounterpart("jeg vil ikke møte Jonas igjen", ["Jonas"])).toBe(true);
    expect(againDeclineForCounterpart("jeg vil ikke se Freja igjen", ["Freja"])).toBe(true);
    expect(againDeclineForCounterpart("jeg vil ikke møte Søren igjen", ["Søren"])).toBe(true);
    expect(againDeclineForCounterpart("jeg vil ikke møtes med Maria igjen", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("jeg vil ikke møte Renée igjen", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("jeg vil gjerne møte Maria igjen", ["Maria"])).toBe(false);
    expect(againDeclineForCounterpart("jeg ønsker ikke å møte Maria igjen", ["Maria"])).toBe(true);
    expect(againDeclineForCounterpart("jeg ønsker ikke å møte Maria igjen", ["Jonas"])).toBe(false);
    expect(againDeclineForCounterpart("jeg ønsker ikke å se Freja igjen", ["Freja"])).toBe(true);
    expect(againDeclineForCounterpart("jeg vil ikke se serien igjen", ["Serien"])).toBe(false);
    expect(againDeclineForCounterpart("jeg vil ikke se filmen igjen", [])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["takk igjen", "neutral", false],
      ["takk", "neutral", false],
      ["tusen takk", "neutral", false],
      ["jeg er ikke sikker på om jeg vil møtes igjen", "neutral", false],
      ["jeg vet ikke om jeg vil møtes igjen", "neutral", false],
      ["det var ikke kjedelig", "neutral", false],
      ["samtalen var ikke kjedelig", "neutral", false],
      ["han var ikke uhøflig", "neutral", false],
      ["det føltes ikke ubehagelig", "neutral", false],
      ["det var ikke kleint", "neutral", false],
      ["filmen var kjedelig", "neutral", false],
      ["maten var fantastisk", "neutral", false],
      ["været var fint", "neutral", false],
      ["kelneren var uhøflig", "neutral", false],
      ["jeg vil gjerne se filmen igjen", "neutral", false],
      ["jeg vil veldig gjerne se filmen igjen", "neutral", false],
      ["jeg vil gjerne se serien igjen", "neutral", false],
      ["jeg vil veldig gjerne se serien igjen", "neutral", false],
      ["serien var interessant", "neutral", false],
      ["jeg er trøtt", "neutral", false],
      ["en kopp kaffe til, takk", "neutral", false],
      ["han kommer i morgen", "neutral", false],
      ["jeg vet det ikke", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["middagen var fantastisk", "neutral", false],
      ["møtet er i morgen klokken syv", "neutral", false],
      ["filmen var interessant", "neutral", false],
      ["stolen var ubehagelig", "neutral", false],
      ["it was great, takk", "positive", false],
      ["not Søren", "neutral", false],
      ["maten var kjedelig", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });

  test("a never-click is negative and never a repeat", () => {
    const neverClicked = [
      "vi klikket aldri", "vi klikket overhodet ikke",
      "vi klikket ikke", "vi klikket absolutt ikke",
      "vi klikket aldri sammen", "vi passet overhodet ikke sammen",
      "vi klikket slett ikke", "vi klikket egentlig ikke",
      "Vi  klikket  slett  ikke", "vi klikket egentlig ikke sammen",
      "vi passet slett ikke sammen", "vi passet egentlig ikke sammen",
    ];
    for (const sample of neverClicked) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
      expect(feedbackOf(sample).again, sample).toBe(false);
    }
  });

  test("praise alone is sentiment, not a repeat preference", () => {
    const praise = [
      "vi hadde god kjemi", "det var god kjemi",
      "vi klikket godt", "vi klikket", "vi passet godt sammen",
      "vi hadde kjemi",
    ];
    for (const sample of praise) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
      expect(feedbackOf(sample).again, sample).toBe(false);
    }
    // An explicit repeat cue after praise still reads as again.
    expect(feedbackOf("vi klikket godt, jeg vil gjerne møtes igjen").again).toBe(true);
    expect(feedbackOf("vi hadde god kjemi, jeg vil gjerne se henne igjen").again).toBe(true);
  });

  test("praise with a refusal or a hedge saves no repeat", () => {
    const refused = "vi hadde god kjemi, men jeg ønsker ikke å møte ham igjen";
    expect(feedbackOf(refused).sentiment).toBe("positive");
    expect(feedbackOf(refused).again).toBe(false);
    expect(againDeclineForCounterpart(refused, [])).toBe(true);
    const refusedSee = "vi klikket godt, men jeg ønsker ikke å se henne igjen";
    expect(feedbackOf(refusedSee).again).toBe(false);
    expect(againDeclineForCounterpart(refusedSee, [])).toBe(true);
    const hedged = [
      "vi hadde god kjemi, men jeg vet ikke om jeg vil møtes igjen",
      "vi klikket godt, men jeg vet ikke om jeg vil møtes igjen",
      "jeg vet ikke om jeg vil møtes igjen, men vi klikket godt",
    ];
    for (const sample of hedged) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(false);
    }
  });
});
