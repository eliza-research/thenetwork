import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Luxembourgish counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "et war wonnerbar", "d'treffen war wonnerbar",
      "d'gespréich war wonnerbar", "et war herrlech",
      "d'treffen war herrlech", "et war ganz schéin",
      "den owend war ganz schéin", "ech hunn et ganz genoss",
      "ech hat vill spaass", "et huet vill spaass gemaach",
      "mir hunn eis gutt verstanen", "d'chemie huet gestëmmt",
      "et huet gutt gepasst", "et war liicht mat him ze schwätzen",
      "et war liicht mat hatt ze schwätzen", "d'gespréich war liicht",
      "et ass gutt gelaf", "et ass ganz gutt gelaf",
      "hien ass ganz léif", "hatt ass ganz léif",
      "hien ass wonnerbar", "hatt ass wonnerbar",
      "d'gespréich huet mir gefall", "d'treffen huet mir gefall",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "mir hunn näischt gemeinsam", "mir hunn wéineg gemeinsam",
      "mir hunn net vill gemeinsam", "et gouf keng chemie",
      "et gouf keng chemie tëscht eis", "keng chemie tëscht eis",
      "net mäin typ", "hien ass net mäin typ",
      "hatt ass net mäin typ", "ech hunn et net genoss",
      "et huet kee spaass gemaach", "mir hunn net harmonéiert",
      "et huet net gepasst", "d'chemie huet net gestëmmt",
      "hien war onhéiflech", "hatt war onhéiflech",
      "ech hunn mech onwuel gefillt", "et war peinlech",
      "et war ganz peinlech", "et war langweileg",
      "d'gespréich war langweileg", "et war schrecklech",
      "d'treffen war schrecklech", "et war komesch",
      "d'stëmmung war komesch", "et war mëttelméisseg",
      "d'treffen war mëttelméisseg", "et war net wonnerbar",
      "et ass net gutt gelaf",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "ech géif dech gär erëm gesinn", "ech wëll dech erëm gesinn",
      "ech géif ana gär erëm gesinn", "ech wëll ana erëm gesinn",
      "ech géif ana maria gär erëm gesinn", "ech wëll ana maria erëm gesinn",
      "mir gesinn eis erëm", "ech hoffen, mir gesinn eis erëm",
      "ech géif gär erëm mat dir schwätzen", "ech géif gär erëm mat him schwätzen",
      "ech géif gär erëm mat hatt schwätzen", "ech géif alpha-beta gär erëm gesinn",
      "et war wonnerbar, ech géif dech gär erëm gesinn",
      "mir gesinn eis erëm geschwënn", "ech hoffen, mir gesinn eis erëm geschwënn",
      "ech wëll marko erëm gesinn", "ech géif marko gär erëm gesinn",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "ech wëll dech net erëm gesinn", "ech wëll dech net méi gesinn",
      "ech hunn keen intressi, dech erëm ze gesinn", "ech wëll eis net erëm gesinn",
      "eemol war genuch", "et brauch kee weidert treffen",
      "ech  wëll dech net erëm gesinn", "et ass gutt gelaf, awer ech wëll dech net erëm gesinn",
      "ech hunn keen intressi dech erëm ze gesinn", "ech wëll eis net méi gesinn",
      "ech  wëll dech net méi gesinn", "et war wonnerbar, awer ech wëll dech net méi gesinn",
      "mir hunn näischt gemeinsam, ech wëll dech net erëm gesinn", "ech hunn keen intressi, dech erëm ze gesinn geschwënn",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("ech wëll ana net erëm gesinn", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ech wëll ana net erëm gesinn", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("ech wëll marko net erëm gesinn", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ech wëll ana net méi gesinn", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ech hunn keen intressi, ana erëm ze gesinn", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ech hunn keen intressi ana erëm ze gesinn", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ech hunn keen intressi, ana maria erëm ze gesinn", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ech wëll ana maria net erëm gesinn", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("ech wëll ana maria net erëm gesinn", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ech wëll josé net erëm gesinn", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ech wëll josé net erëm gesinn", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("ech wëll jose\u0301 net erëm gesinn", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("ech wëll robin net erëm gesinn", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("ech wëll robin net erëm gesinn", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("ech wëll jon net erëm gesinn", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ech géif ana gär erëm gesinn", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ech géif de film gär erëm gesinn", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ech wëll mäi brudder net erëm gesinn", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ech wëll dech net erëm gesinn", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ech wëll marko net erëm gesinn", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ech si net sécher, ech géif ana gär erëm gesinn", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ech wëll alpha-beta net erëm gesinn", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ech wëll alpha-beta net erëm gesinn", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ech wëll alpha-beta net erëm gesinn", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("ech hunn keen intressi, alpha-beta erëm ze gesinn", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("ech hunn keen intressi, alpha-beta erëm ze gesinn", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("ech  wëll ana net erëm gesinn", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("ech wëll meng schwëster net erëm gesinn", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ech wëll ana net erëm gesinn", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("ech hunn keen intressi, ana maria erëm ze gesinn", ["Ana"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["merci", "neutral", false],
      ["villmools merci", "neutral", false],
      ["nach eng kéier merci", "neutral", false],
      ["nach eng kéier villmools merci", "neutral", false],
      ["ech si net sécher, ech géif dech gär erëm gesinn", "neutral", false],
      ["vläicht gesinn mir eis erëm", "neutral", false],
      ["ech si net sécher, ech géif ana gär erëm gesinn", "neutral", false],
      ["ech géif dech gär erëm gesinn, awer ech si net sécher", "neutral", false],
      ["ech si net sécher, awer ech géif dech gär erëm gesinn", "neutral", true],
      ["ech si net sécher, awer ech géif ana gär erëm gesinn", "neutral", true],
      ["de film war wonnerbar", "neutral", false],
      ["de film war langweileg", "neutral", false],
      ["de kaffi war gutt", "neutral", false],
      ["de kaffi war schlecht", "neutral", false],
      ["d'iessen war gutt", "neutral", false],
      ["d'iessen war schlecht", "neutral", false],
      ["d'musek war wonnerbar", "neutral", false],
      ["d'wieder war schrecklech", "neutral", false],
      ["d'plaz war wonnerbar", "neutral", false],
      ["de personal war léif", "neutral", false],
      ["de personal war onhéiflech", "neutral", false],
      ["de stull war onbequem", "neutral", false],
      ["ech hunn de kaffi gär", "neutral", false],
      ["ech hunn de kaffi net gär", "neutral", false],
      ["de film huet mir gefall", "neutral", false],
      ["d'musek huet mir gefall", "neutral", false],
      ["ech géif de film gär erëm gesinn", "neutral", false],
      ["ech géif d'musek gär erëm héieren", "neutral", false],
      ["ech géif mäi brudder gär erëm gesinn", "neutral", false],
      ["ech géif meng schwëster gär erëm gesinn", "neutral", false],
      ["ech wëll mäi brudder net erëm gesinn", "neutral", false],
      ["ech wëll meng schwëster net erëm gesinn", "neutral", false],
      ["et war net langweileg", "neutral", false],
      ["ech hunn mech net onwuel gefillt", "neutral", false],
      ["hien war net onhéiflech", "neutral", false],
      ["et war net komesch", "neutral", false],
      ["et war net schrecklech", "neutral", false],
      ["ech si midd", "neutral", false],
      ["ech hunn hong", "neutral", false],
      ["ech schaffen muer", "neutral", false],
      ["mir gesinn eis muer", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
