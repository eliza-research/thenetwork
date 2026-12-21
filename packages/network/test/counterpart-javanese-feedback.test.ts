import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Javanese counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "apik banget", "tenan apik",
      "nyenengake banget", "seneng ketemu kowe",
      "ngobrole gampang banget", "obrolane apik banget",
      "awakdewe cocok banget", "aku karo dheweke cocok banget",
      "aku ngguyu terus", "dheweke apikan banget",
      "dheweke lucu banget", "rasane kepenak",
      "wektune nyenengake banget", "ketemune apik banget",
      "obrolane gayeng", "obrolane gampang",
      "senengane padha", "nyambung banget",
      "seneng ketemu dheweke", "aku seneng banget",
      "seneng banget ketemu kowe", "dheweke grapyak",
      "obrolane nyambung banget", "gampang diajak omong",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ora ana kecocokan", "ora ana sing padha",
      "awakdewe ora cocok", "ora cocok babar blas",
      "senengane ora ana sing padha", "obrolane ora nyenengake",
      "dudu tipeku", "ora tipeku",
      "dudu seleraku", "aku ora seneng babar blas",
      "aku ora seneng", "obrolane mboseni",
      "ketemune mboseni", "mboseni banget",
      "aku ora kepenak", "rasane aneh",
      "hawane rasane aneh", "dheweke ora sopan",
      "dheweke kasar", "dheweke kasar banget",
      "ketemune elek banget", "biasa wae",
      "ora ana sing bisa diomongake", "ngobrol karo dheweke angel",
      "rasane kikuk", "aku kikuk banget",
      "ketemune ora nyenengake", "ya ngono wae",
      "obrolane mboseni banget", "aku ora kepenak banget",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "pengin ketemu maneh", "seneng yen ketemu maneh",
      "pengin ngobrol maneh", "pengin ketemu maneh karo dheweke",
      "pengin ketemu ana maneh", "pengin ketemu ana maria maneh",
      "tenan pengin ketemu maneh", "ketemu maneh ya",
      "seneng yen bisa ketemu maneh", "pengin ketemu maneh karo kowe",
      "pengin ngobrol maneh karo ana", "aku pengin ketemu maneh",
      "pengin ketemu sepisan maneh", "aku pengin ketemu sepisan maneh",
      "pengin ketemu sepisan maneh karo kowe", "pengin ngobrol maneh karo dheweke",
      "pengin ketemu alpha-beta maneh",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ora pengin ketemu maneh", "ora pengin ketemu sepisan maneh",
      "ora pengin ngobrol maneh", "ora pengin ketemu maneh karo dheweke",
      "ora pengin ketemu maneh karo kowe", "sepisan wae cukup",
      "kanggo aku sepisan wae cukup", "ora ana rencana ketemu maneh",
      "ora pengin ngobrol maneh karo dheweke", "ora pengin  ketemu maneh",
      "ora ana kepinginan ketemu maneh", "ora perlu ketemu maneh",
      "aku ora pengin ketemu maneh", "ora gelem ketemu maneh",
      "ora perlu ketemu sepisan maneh", "ora kepengin ketemu maneh",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ora pengin ketemu ana maneh", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ora pengin ketemu ana maneh", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ora pengin ketemu marko maneh", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ora pengin ketemu maneh karo ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ora pengin ngobrol maneh karo ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ora pengin ketemu ana maria maneh", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ora pengin ketemu ana maria maneh", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ora pengin ketemu ana maria sepisan maneh", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ora pengin ketemu josé maneh", ["Jos\u00e9"])).toBe(true);
    expect(againDeclineForCounterpart("ora pengin ketemu josé maneh", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("ora pengin ketemu josé maneh", ["Jos\u00e9"])).toBe(true);
    expect(againDeclineForCounterpart("ora pengin ketemu robin maneh", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("ora pengin ketemu robin maneh", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("ora pengin ketemu jon maneh", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("pengin ketemu ana maneh", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("pengin nonton film maneh", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ora pengin ketemu adhiku maneh", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ora pengin ketemu maneh karo kowe", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ora pengin ketemu marko maneh", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ora pengin ketemu minh maneh", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("ora pengin ketemu karo minh maneh", ["Minh"])).toBe(true);
    expect(againDeclineForCounterpart("mbokmenawa pengin ketemu ana maneh", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ora pengin ketemu mbakyuku maneh", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ora pengin ketemu mbak ana maneh", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ora pengin ketemu alpha-beta maneh", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ora pengin ketemu alpha-beta maneh", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ora pengin ketemu alpha-beta maneh", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("ora pengin ketemu maneh karo alpha-beta", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ora pengin ketemu maneh karo alpha-beta", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ora pengin ngobrol karo alpha-beta maneh", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ora pengin ngobrol karo alpha-beta maneh", ["Beta"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["matur nuwun", "neutral", false],
      ["matur nuwun banget", "neutral", false],
      ["suwun banget", "neutral", false],
      ["matur nuwun maneh", "neutral", false],
      ["mbokmenawa pengin ketemu maneh", "neutral", false],
      ["mbokmenawa ketemu maneh ya", "neutral", false],
      ["mbokmenawa seneng yen ketemu maneh", "neutral", false],
      ["mbokmenawa pengin ketemu ana maneh", "neutral", false],
      ["durung mesthi, pengin ketemu maneh", "neutral", false],
      ["ora mesthi, pengin ketemu maneh", "neutral", false],
      ["durung mesthi, pengin ketemu ana maneh", "neutral", false],
      ["pengin ketemu maneh, nanging durung mesthi", "neutral", false],
      ["durung mesthi, pengin ketemu maneh apa ora", "neutral", false],
      ["mbokmenawa pengin ngobrol maneh", "neutral", false],
      ["mbokmenawa pengin ketemu maneh karo kowe", "neutral", false],
      ["mbokmenawa pengin ngobrol maneh karo dheweke", "neutral", false],
      ["mbokmenawa aku pengin ketemu maneh karo kowe", "neutral", false],
      ["durung mesthi, pengin ketemu maneh karo kowe", "neutral", false],
      ["isih ragu, pengin ketemu maneh", "neutral", false],
      ["mbokmenawa pengin ketemu alpha-beta maneh", "neutral", false],
      ["durung mesthi, nanging pengin ketemu maneh", "neutral", true],
      ["durung mesthi, nanging pengin ketemu ana maneh", "neutral", true],
      ["kopine enak banget", "neutral", false],
      ["kopine apik banget", "neutral", false],
      ["kopi enak", "neutral", false],
      ["panganane enak banget", "neutral", false],
      ["musike apik banget", "neutral", false],
      ["film e nyenengake banget", "neutral", false],
      ["panggonane apik banget", "neutral", false],
      ["hawane apik banget", "neutral", false],
      ["kopine elek banget", "neutral", false],
      ["kopine mboseni", "neutral", false],
      ["panganan enak banget", "neutral", false],
      ["film e apik banget", "neutral", false],
      ["film e nyenengake banget tenan", "neutral", false],
      ["film e mboseni", "neutral", false],
      ["musike apik", "neutral", false],
      ["hawane elek banget", "neutral", false],
      ["hawane elek", "neutral", false],
      ["pegawene grapyak banget", "neutral", false],
      ["pegawene kasar banget", "neutral", false],
      ["pengin ketemu adhiku maneh", "neutral", false],
      ["pengin ketemu mbakyuku maneh", "neutral", false],
      ["panggonane elek banget", "neutral", false],
      ["kursine atos banget", "neutral", false],
      ["aku seneng kopi", "neutral", false],
      ["aku ora seneng kopi", "neutral", false],
      ["aku seneng musik", "neutral", false],
      ["pengin nonton film", "neutral", false],
      ["pengin ngrungokake musik", "neutral", false],
      ["pengin nonton film maneh", "neutral", false],
      ["ora pengin ketemu adhiku maneh", "neutral", false],
      ["ora pengin ketemu mbakyuku maneh", "neutral", false],
      ["pengin ketemu adhiku sepisan maneh", "neutral", false],
      ["pengin ketemu maneh karo adhiku", "neutral", false],
      ["pengin ketemu sepisan maneh karo adhiku", "neutral", false],
      ["adhiku pengin ketemu maneh", "neutral", false],
      ["adhiku pengin ketemu sepisan maneh", "neutral", false],
      ["obrolane ora mboseni", "neutral", false],
      ["rasane ora kikuk", "neutral", false],
      ["dheweke ora kasar", "neutral", false],
      ["rasane ora aneh", "neutral", false],
      ["ketemune ora elek banget", "neutral", false],
      ["aku kesel banget", "neutral", false],
      ["aku luwe banget", "neutral", false],
      ["sesuk aku ana gawean", "neutral", false],
      ["sesuk ketemu kowe", "neutral", false],
      ["aku mulih dhisik", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
