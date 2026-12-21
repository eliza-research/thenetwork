import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Welsh counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "roedd e'n wych", "roedd y sgwrs yn wych",
      "roedd y cyfarfod yn wych", "roedd hi'n wych",
      "roedden ni'n cyd-dynnu'n dda", "fe wnaethon ni gyd-dynnu'n dda",
      "roedd cemeg dda rhyngon ni", "roedd cysylltiad da rhyngon ni",
      "fe wnes i fwynhau'n fawr", "mwynheais i'n fawr",
      "roedd hi'n hawdd siarad ag e", "roedd hi'n hawdd siarad â hi",
      "roedd y sgwrs yn hawdd", "roeddwn i'n hoffi'r sgwrs",
      "fe gawson ni hwyl", "roedden ni'n cael hwyl",
      "roedd llawer o hwyl", "cawson ni amser gwych",
      "cawson ni amser da", "roedd e'n dda",
      "aeth e'n dda", "aeth hi'n dda",
      "aeth popeth yn dda", "roedd e'n hyfryd",
      "roedd hi'n hyfryd", "roedd e'n garedig",
      "roedd hi'n garedig", "roedd e'n ddoniol",
      "roedd hi'n ddoniol", "mae e'n berson hyfryd",
      "mae hi'n berson hyfryd",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "doedd dim byd yn gyffredin rhyngon ni", "doedd dim llawer yn gyffredin rhyngon ni",
      "doedd dim llawer i'w ddweud rhyngon ni", "doedd dim cemeg rhyngon ni",
      "doedd dim cysylltiad rhyngon ni", "doedd dim cysylltiad o gwbl",
      "nid fy math i yw e", "nid fy math i yw hi",
      "dydy e ddim yn fy math i", "dydy hi ddim yn fy math i",
      "nes i ddim mwynhau", "ni fwynheais i",
      "doeddwn i ddim yn hoffi'r sgwrs", "roedd e'n anghwrtais",
      "roedd hi'n anghwrtais", "roedd e'n gas",
      "roedd hi'n gas", "doedd e ddim yn wych",
      "doedd hi ddim yn wych", "doedd e ddim yn dda",
      "roeddwn i'n anghyfforddus", "teimlais i'n anghyfforddus",
      "fe deimlais i'n anghyfforddus", "roedd e'n ofnadwy",
      "roedd e'n wael", "roedd y sgwrs yn ddiflas",
      "roedd e'n ddiflas", "roedd e'n hynod ddiflas",
      "roedd e'n lletchwith", "roedd yr awyrgylch yn rhyfedd",
      "roedd e'n rhyfedd", "roedd e'n weddol",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "hoffwn i gyfarfod eto", "byddwn i'n hoffi cyfarfod eto",
      "hoffwn i gyfarfod â chi eto", "hoffwn i gyfarfod â ti eto",
      "hoffwn i gyfarfod ag ana eto", "hoffwn i gyfarfod ag ana maria eto",
      "hoffwn i gyfarfod eto ag ana", "hoffwn i dy weld di eto",
      "hoffwn i weld ana eto", "gobeithio y byddwn ni'n cyfarfod eto",
      "gadewch i ni gyfarfod eto", "hoffwn i siarad eto",
      "hoffwn i siarad â chi eto", "hoffwn i gyfarfod ag alpha-beta eto",
      "roedd e'n wych, hoffwn i gyfarfod eto",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "hoffwn i ddim cyfarfod eto", "dydw i ddim eisiau cyfarfod eto",
      "byddai'n well gen i beidio â chyfarfod eto", "does gen i ddim diddordeb mewn cyfarfod eto",
      "hoffwn i ddim cyfarfod â chi eto", "hoffwn i ddim cyfarfod â ti eto",
      "hoffwn i ddim cyfarfod eto â chi", "hoffwn i ddim dy weld di eto",
      "mae unwaith yn ddigon", "unwaith yn ddigon",
      "does dim angen cyfarfod eto", "hoffwn  i ddim cyfarfod eto",
      "roedd e'n dda ond hoffwn i ddim cyfarfod eto",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod ag ana eto", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod ag ana eto", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod â marko eto", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod eto ag ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("dydw i ddim eisiau cyfarfod ag ana eto", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("byddai'n well gen i beidio â chyfarfod ag ana eto", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("does gen i ddim diddordeb mewn cyfarfod ag ana eto", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("hoffwn i ddim gweld ana eto", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("hoffwn i ddim gweld ana eto", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod ag ana maria eto", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod ag ana maria eto", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod ag josé eto", ["Jos\u00e9"])).toBe(true);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod ag josé eto", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod ag jose\u0301 eto", ["Jos\u00e9"])).toBe(true);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod â robin eto", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod â robin eto", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod â jon eto", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("hoffwn i gyfarfod ag ana eto", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("hoffwn i weld y ffilm eto", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod â fy mrawd eto", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod â chi eto", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod â marko eto", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("dw i ddim yn siŵr, hoffwn i gyfarfod ag ana eto", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod ag alpha-beta eto", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod ag alpha-beta eto", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod ag alpha-beta eto", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod eto ag alpha-beta", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("hoffwn i ddim cyfarfod eto ag alpha-beta", ["Beta"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["diolch", "neutral", false],
      ["diolch yn fawr", "neutral", false],
      ["diolch unwaith eto", "neutral", false],
      ["diolch eto", "neutral", false],
      ["dw i ddim yn siŵr, hoffwn i gyfarfod eto", "neutral", false],
      ["dw i ddim yn gwbl siŵr, hoffwn i gyfarfod eto", "neutral", false],
      ["efallai y byddwn ni'n cyfarfod eto", "neutral", false],
      ["efallai, hoffwn i gyfarfod eto", "neutral", false],
      ["dw i ddim yn siŵr am gyfarfod eto", "neutral", false],
      ["dw i ddim yn siŵr, hoffwn i gyfarfod ag ana eto", "neutral", false],
      ["hoffwn i gyfarfod eto, ond dw i ddim yn siŵr", "neutral", false],
      ["dw i ddim yn siŵr, ond hoffwn i gyfarfod eto", "neutral", true],
      ["dw i ddim yn siŵr, ond hoffwn i gyfarfod ag ana eto", "neutral", true],
      ["roedd y ffilm yn wych", "neutral", false],
      ["roedd y ffilm yn ddiflas", "neutral", false],
      ["roedd y coffi'n dda", "neutral", false],
      ["roedd y coffi'n wael", "neutral", false],
      ["roedd y bwyd yn dda", "neutral", false],
      ["roedd y gerddoriaeth yn wych", "neutral", false],
      ["roedd y tywydd yn wael", "neutral", false],
      ["roedd y lle'n hyfryd", "neutral", false],
      ["roedd y staff yn garedig", "neutral", false],
      ["roedd y staff yn anghwrtais", "neutral", false],
      ["roedd y staff yn gas", "neutral", false],
      ["roedd y gadair yn galed", "neutral", false],
      ["roeddwn i'n hoffi'r coffi", "neutral", false],
      ["doeddwn i ddim yn hoffi'r coffi", "neutral", false],
      ["roeddwn i'n hoffi'r ffilm", "neutral", false],
      ["roeddwn i'n hoffi'r gerddoriaeth", "neutral", false],
      ["hoffwn i weld y ffilm eto", "neutral", false],
      ["hoffwn i gyfarfod â fy mrawd eto", "neutral", false],
      ["hoffwn i gyfarfod â fy chwaer eto", "neutral", false],
      ["hoffwn i ddim cyfarfod â fy mrawd eto", "neutral", false],
      ["hoffwn i ddim cyfarfod eto â fy chwaer", "neutral", false],
      ["doedd e ddim yn ddiflas", "neutral", false],
      ["doedd e ddim yn lletchwith", "neutral", false],
      ["doedd e ddim yn anghwrtais", "neutral", false],
      ["doedd e ddim yn rhyfedd", "neutral", false],
      ["doedd e ddim yn ofnadwy", "neutral", false],
      ["roeddwn i'n flinedig", "neutral", false],
      ["roeddwn i'n llwglyd", "neutral", false],
      ["mae gen i waith yfory", "neutral", false],
      ["byddwn ni'n cyfarfod yfory", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
