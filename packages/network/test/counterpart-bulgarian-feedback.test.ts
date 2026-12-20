import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Bulgarian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "тя много ми хареса", "срещата беше страхотна",
      "срещата беше много приятна", "разговорът беше интересен",
      "беше много приятно", "той е много мил",
      "между нас имаше химия", "паснахме си",
      "лесно се говори с нея", "много се смяхме",
      "прекарахме чудесно", "имаме много общо",
      "тя е мила", "тя е много забавна",
      "той е интересен", "хареса ми да се запознаем",
      "мина много добре", "прекарахме страхотно",
      "беше забавно", "вечерта беше чудесна",
      "тя е симпатична", "те са мили",
      "срещите бяха страхотни", "разговорите бяха интересни",
      "радвам се, че се запознахме",
      "тя беше мила", "той беше мил", "те бяха мили",
      "беше ми приятно", "беше ми много приятно",
      "срещата мина страхотно", "мина страхотно",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "нямаше химия", "никаква химия",
      "не си паснахме", "нямаме нищо общо",
      "нямаме много общо", "не е моят тип",
      "не е за мен", "тя не ми хареса",
      "не се забавлявах", "срещата беше скучна",
      "разговорът беше скучен", "той беше много скучен",
      "чувствах се неудобно", "беше неловко",
      "той беше груб", "държа се грубо",
      "тя беше студена", "срещата беше ужасна",
      "беше ужасно", "тя е странна",
      "странна атмосфера", "нищо особено",
      "мина много зле", "не беше забавно",
      "неприятно изживяване", "скучаех",
      "не ми хареса", "той е странен",
      "беше скучно", "беше неприятно",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "бих искала да се срещнем отново", "искам да я видя отново",
      "искам да го видя отново", "нека се срещнем отново",
      "надявам се да се срещнем отново",
      "надявам се, че ще се срещнем отново",
      "искам да видя Мария отново",
      "искам да се срещна с Мария отново",
      "искам да се срещнем пак",
      "искам да го направим отново",
      "срещата беше страхотна, искам да се срещнем отново",
      "бих искал да се срещнем отново",
      "искам да се видим отново", "искам да се видим пак",
      "желая да се срещнем отново", "желая да я видя отново",
      "да се срещнем отново",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "не искам да се срещнем отново", "не искам да я виждам повече",
      "не искам да го виждам повече",
      "нямам желание да се срещнем отново",
      "един път е достатъчно", "няма смисъл да се срещнем отново",
      "не искам да ги виждам повече",
      "не  искам  да  се  срещнем  отново",
      "повече не искам да се срещам",
      "не бих искала да се срещнем отново",
      "не искам да го правим отново",
      "не желая да се срещнем отново", "не желая да се срещнем пак",
      "не искам да се видим отново", "не желая да се видим отново",
      "не желая да я видя отново", "не желая да го видя пак",
      "не желая да го направим отново",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("не искам да видя Мария отново", ["Мария"])).toBe(true);
    expect(againDeclineForCounterpart("не искам да видя Мария отново", ["Иван"])).toBe(false);
    expect(againDeclineForCounterpart("не искам да видя Иван отново", ["Иван"])).toBe(true);
    expect(againDeclineForCounterpart("не искам да се срещам с Мария повече", ["Мария"])).toBe(true);
    expect(againDeclineForCounterpart("не искам да се срещна с Анна-Мария отново", ["Анна-Мария"])).toBe(true);
    expect(againDeclineForCounterpart("не искам да видя Renée отново", ["Renée"])).toBe(true);
    // Accent folding runs both ways: the kept name is folded too.
    expect(againDeclineForCounterpart("не искам да видя Renée отново", ["Renee"])).toBe(true);
    expect(againDeclineForCounterpart("не искам да видя Renee отново", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("не искам да видя Renée отново", ["Мария"])).toBe(false);
    expect(againDeclineForCounterpart("искам да видя Мария отново", ["Мария"])).toBe(false);
    expect(againDeclineForCounterpart("не искам да видя филма отново", ["Мария"])).toBe(false);
    expect(againDeclineForCounterpart("не желая да видя Мария отново", ["Мария"])).toBe(true);
    expect(againDeclineForCounterpart("не желая да видя Мария отново", ["Иван"])).toBe(false);
    expect(againDeclineForCounterpart("не желая да се срещна с Мария отново", ["Мария"])).toBe(true);
    expect(againDeclineForCounterpart("не желая да се срещам с Мария повече", ["Мария"])).toBe(true);
  });

  test("every meet-again cue paired with its negation declines", () => {
    const pairs: [string, string][] = [
      ["искам да я видя отново", "не искам да я видя отново"],
      ["искам да го видя пак", "не искам да го видя пак"],
      ["искам да ги видя отново", "не искам да ги видя отново"],
      ["искам да се срещнем отново", "не искам да се срещнем отново"],
      ["искам да се срещнем пак", "не искам да се срещнем пак"],
      ["бих искала да се срещнем отново", "не бих искала да се срещнем отново"],
      ["бих искала да се срещнем пак", "не бих искала да се срещнем пак"],
      ["бих искал да се срещнем пак", "не бих искал да се срещнем пак"],
      ["искам да го направим отново", "не искам да го направим отново"],
      ["искам да го направим пак", "не искам да го направим пак"],
      ["искам да го правим отново", "не искам да го правим отново"],
      ["нека се срещнем отново", "нека не се срещнем отново"],
      ["да се срещнем отново", "да не се срещнем отново"],
      ["надявам се да се срещнем отново", "не надявам се да се срещнем отново"],
      ["искам да видя Мария отново", "не искам да видя Мария отново"],
      ["искам да видя Мария пак", "не искам да видя Мария пак"],
      ["искам да се срещна с Мария отново", "не искам да се срещна с Мария отново"],
      ["искам да се срещна с Мария пак", "не искам да се срещна с Мария пак"],
      ["желая да се срещнем отново", "не желая да се срещнем отново"],
      ["желая да се срещнем пак", "не желая да се срещнем пак"],
      ["желая да я видя отново", "не желая да я видя отново"],
      ["желая да го видя пак", "не желая да го видя пак"],
      ["желая да го направим отново", "не желая да го направим отново"],
      ["желая да видя Мария отново", "не желая да видя Мария отново"],
      ["желая да се срещна с Мария отново", "не желая да се срещна с Мария отново"],
      ["искам да се видим отново", "не искам да се видим отново"],
      ["искам да се видим пак", "не искам да се видим пак"],
      ["желая да се видим отново", "не желая да се видим отново"],
    ];
    for (const [positive, negated] of pairs) {
      expect(feedbackOf(positive).again, positive).toBe(true);
      expect(feedbackOf(negated).again, negated).toBe(false);
      const names = negated.includes("Мария") ? ["Мария"] : [];
      expect(againDeclineForCounterpart(negated, names), negated).toBe(true);
    }
  });

  test("a сигурна, че hedge is neither a yes nor a refusal", () => {
    const hedges = [
      "не съм сигурна, че искам да я видя пак",
      "не съм сигурен, че искам да го видя пак",
      "не съм сигурна, че искам да се срещнем отново",
      "не съм сигурна, че искам да видя Мария отново",
      "не съм сигурна дали искам да го направим отново",
      "не знам дали искам да я видя пак",
      "не съм сигурна дали искам да се видим отново",
      "не съм сигурна, че желая да се срещнем отново",
    ];
    for (const sample of hedges) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(feedbackOf(sample).sentiment, sample).toBe("neutral");
      expect(againDeclineForCounterpart(sample, ["Мария"]), sample).toBe(false);
    }
  });

  test("the sea never enters the name slot", () => {
    const sea = [
      "искам да видя морето отново", "искам да видя морето пак",
      "не искам да видя морето отново", "бих искала да видя морето отново",
    ];
    for (const sample of sea) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, ["Мария"]), sample).toBe(false);
    }
    expect(feedbackOf("искам да видя Мария отново").again).toBe(true);
  });

  test("photos, an exhibition and a performance never enter the name slot", () => {
    const objects = [
      "искам да видя снимките отново", "не искам да видя снимките отново",
      "желая да видя снимките отново", "не желая да видя снимките отново",
      "искам да видя изложбата отново", "не искам да видя изложбата отново",
      "искам да видя спектакъла отново", "не искам да видя спектакъла отново",
      "не желая да видя изложбата отново", "не желая да видя спектакъла отново",
    ];
    for (const sample of objects) {
      expect(feedbackOf(sample).sentiment, sample).toBe("neutral");
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, ["Мария"]), sample).toBe(false);
    }
    expect(feedbackOf("искам да видя Мария отново").again).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["благодаря отново", "neutral", false],
      ["отново благодаря", "neutral", false],
      ["много благодаря", "neutral", false],
      ["благодаря", "neutral", false],
      ["не съм сигурна дали искам да се срещнем отново", "neutral", false],
      ["не знам дали искам да я видя отново", "neutral", false],
      ["не беше скучно", "neutral", false],
      ["разговорът не беше скучен", "neutral", false],
      ["той не беше груб", "neutral", false],
      ["не се чувствах неудобно", "neutral", false],
      ["не беше неудобно", "neutral", false],
      ["филмът беше скучен", "neutral", false],
      ["храната беше страхотна", "neutral", false],
      ["времето беше хубаво", "neutral", false],
      ["сервитьорът беше груб", "neutral", false],
      ["искам да гледам филма отново", "neutral", false],
      ["не искам да гледам филма отново", "neutral", false],
      ["уморена съм", "neutral", false],
      ["още едно кафе, моля", "neutral", false],
      ["той пристига утре", "neutral", false],
      ["не знам", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["вечерята беше чудесна", "neutral", false],
      ["срещата е утре в седем", "neutral", false],
      ["филмът беше интересен", "neutral", false],
      ["столът беше неудобен", "neutral", false],
      ["it was great, благодаря", "positive", false],
      ["не ми хареса храната", "neutral", false],
      ["тя не е странна", "neutral", false],
      ["искам да видя филма отново", "neutral", false],
      ["не искам да видя филма отново", "neutral", false],
      ["тя не беше мила", "neutral", false],
      ["той не беше мил", "neutral", false],
      ["не беше ми приятно", "neutral", false],
      ["срещата не мина страхотно", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
