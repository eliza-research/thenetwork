import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Kazakh counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "өте жақсы болды", "маған өте ұнады",
      "өте жағымды болды", "сенімен танысқан жағымды болды",
      "сөйлесу оңай болды", "әңгіме өте жақсы болды",
      "жақсы тіл табыстық", "ортақ нәрселеріміз көп",
      "көп күлдік", "ол өте мейірімді",
      "ол өте қызықты", "өзімді жайлы сезіндім",
      "уақыт тез өтті", "өте әсерлі болды",
      "кездесу өте жақсы болды", "әңгіме қызықты болды",
      "әңгіме жақсы жалғасты", "бір-бірімізге сай келдік",
      "ортақ қызығушылықтарымыз бар", "онымен танысқан жағымды болды",
      "өзімді өте жақсы сезіндім", "танысқаныма қуаныштымын",
      "ол өте жақсы адам", "керемет болды",
      "жақсы уақыт өткіздік",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "мүлдем тіл табыса алмадық", "бір-бірімізді түсінбедік",
      "химия жоқ", "арамызда химия жоқ",
      "ортақ ештеңеміз жоқ", "ортақ қызығушылықтарымыз жоқ",
      "әңгіме жақсы болмады", "ол менің талғамым емес",
      "менің талғамым емес", "менің стилім емес",
      "маған мүлдем ұнамады", "еш ләззат алмадым",
      "әңгіме қызықсыз болды", "кездесу қызықсыз болды",
      "қызықсыз болды", "өзімді ыңғайсыз сезіндім",
      "біртүрлі орта болды", "жағдай біртүрлі болды",
      "ол сыпайы емес", "ол дөрекі",
      "ол өте дөрекі", "кездесу қорқынышты болды",
      "орташа болды", "әңгімелесетін ештеңе болмады",
      "әңгіме жақсы жүрмеді", "өзімді шиеленіскен сезіндім",
      "маған ұнамады", "кездесу жақсы болмады",
      "онымен сөйлесу қиын болды", "әңгіме өте қызықсыз болды",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "қайта кездескім келеді", "қуанышпен қайта кездесемін",
      "қайта сөйлескім келеді", "онымен қайта кездескім келеді",
      "anaмен қайта кездескім келеді", "ana mariaмен қайта кездескім келеді",
      "шын мәнінде қайта кездескім келеді", "қайта көріскім келеді",
      "қайта кездесейік", "келесі жолы қуанышпен кездесемін",
      "сенімен қайта кездескім келеді", "anaмен қайта сөйлескім келеді",
      "қайта кездесуді қалаймын", "тағы кездескім келеді",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "қайта кездескім келмейді", "енді кездескім келмейді",
      "қайта сөйлескім келмейді", "қайта көргім келмейді",
      "сенімен қайта кездескім келмейді", "бір рет жеткілікті",
      "маған бір рет жеткілікті", "қайта кездесуді жоспарламаймын",
      "онымен қайта кездескім келмейді", "қайта  кездескім келмейді",
      "енді сөйлескім келмейді", "онымен қайта сөйлескім келмейді",
      "оны қайта көргім келмейді", "қайта кездесеміз деп ойламаймын",
      "екінші кездесуді қаламаймын", "қайта кездесуді қаламаймын",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("anaмен қайта кездескім келмейді", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("anaмен қайта кездескім келмейді", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("markoмен қайта кездескім келмейді", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("қайта anaмен кездескім келмейді", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("anaмен қайта сөйлескім келмейді", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ana mariaмен қайта кездескім келмейді", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ana mariaмен қайта кездескім келмейді", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ana mariaмен енді кездескім келмейді", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("joséмен қайта кездескім келмейді", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("joséмен қайта кездескім келмейді", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("joséмен қайта кездескім келмейді", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("robinмен қайта кездескім келмейді", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("robinмен қайта кездескім келмейді", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("jonмен қайта кездескім келмейді", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("anaмен қайта кездескім келеді", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("қайта фильм көргім келеді", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ағаммен қайта кездескім келмейді", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("сенімен қайта кездескім келмейді", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("markoмен қайта кездескім келмейді", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("minhмен қайта кездескім келмейді", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("minhмен қайта сөйлескім келмейді", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("бәлкім anaмен қайта кездескім келеді", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("әпкеммен қайта кездескім келмейді", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("мырза anaмен қайта кездескім келмейді", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["рахмет", "neutral", false],
      ["үлкен рахмет", "neutral", false],
      ["саған үлкен рахмет", "neutral", false],
      ["қайта рахмет", "neutral", false],
      ["бәлкім қайта кездескім келеді", "neutral", false],
      ["бәлкім қайта кездесуді қалаймын", "neutral", false],
      ["бәлкім қуанышпен қайта кездесемін", "neutral", false],
      ["бәлкім anaмен қайта кездескім келеді", "neutral", false],
      ["сенімді емеспін, қайта кездескім келеді", "neutral", false],
      ["сенімді емеспін қайта кездескім келеді", "neutral", false],
      ["сенімді емеспін, anaмен қайта кездескім келеді", "neutral", false],
      ["қайта кездескім келеді, бірақ сенімді емеспін", "neutral", false],
      ["сенімді емеспін, қайта сөйлескім келе ме, жоқ па", "neutral", false],
      ["бәлкім қайта кездесейік", "neutral", false],
      ["сенімді емеспін, бірақ қайта кездескім келеді", "neutral", true],
      ["сенімді емеспін, бірақ anaмен қайта кездескім келеді", "neutral", true],
      ["кофе өте жақсы болды", "neutral", false],
      ["кофе керемет болды", "neutral", false],
      ["Кофе керемет болды.", "neutral", false],
      ["фильм керемет болды", "neutral", false],
      ["тамақ өте жақсы болды", "neutral", false],
      ["фильм өте жақсы болды", "neutral", false],
      ["фильм қызықсыз болды", "neutral", false],
      ["музыка өте жақсы болды", "neutral", false],
      ["ауа райы өте жақсы болды", "neutral", false],
      ["ауа райы қорқынышты болды", "neutral", false],
      ["даяшы өте мейірімді болды", "neutral", false],
      ["даяшы өте дөрекі болды", "neutral", false],
      ["қызметкерлер өте мейірімді болды", "neutral", false],
      ["қызметкерлер өте дөрекі болды", "neutral", false],
      ["мейрамхана өте жақсы болды", "neutral", false],
      ["мейрамхана қорқынышты болды", "neutral", false],
      ["орындық өте қатты болды", "neutral", false],
      ["кофені жақсы көремін", "neutral", false],
      ["кофені ұнатпаймын", "neutral", false],
      ["музыканы жақсы көремін", "neutral", false],
      ["музыка тыңдағанды жақсы көремін", "neutral", false],
      ["фильм көргенді жақсы көремін", "neutral", false],
      ["қайта фильм көргім келеді", "neutral", false],
      ["ағаммен қайта кездескім келмейді", "neutral", false],
      ["әпкеммен қайта кездескім келмейді", "neutral", false],
      ["әңгіме қызықсыз емес еді", "neutral", false],
      ["өзімді ыңғайсыз сезінбедім", "neutral", false],
      ["ол дөрекі емес еді", "neutral", false],
      ["жағдай біртүрлі емес еді", "neutral", false],
      ["кездесу қорқынышты емес еді", "neutral", false],
      ["шаршадым", "neutral", false],
      ["ашпын", "neutral", false],
      ["ертең жұмысым бар", "neutral", false],
      ["ертең сені көремін", "neutral", false],
      ["үйге бара жатырмын", "neutral", false],
      ["бүгін жаңбыр жауып тұр", "neutral", false],
      ["ертең тағы жұмысым бар", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
