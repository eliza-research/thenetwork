import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Scottish Gaelic counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "bha a' choinneamh sgoinneil", "bha a' choinneamh mìorbhaileach",
      "bha an fheasgar sgoinneil", "bha an còmhradh math",
      "chòrd a' choinneamh rium gu mòr", "chòrd an còmhradh rium gu mòr",
      "chòrd e rium gu mòr", "fhuair sinn air adhart gu math còmhla",
      "chaidh sinn air adhart gu math", "tha tòrr againn ann an cumantas",
      "tha e furasta bruidhinn riut", "tha e furasta bruidhinn ribh",
      "tha mi toilichte gun do choinnich mi riut",
      "tha mi toilichte gun do choinnich mi ribh",
      "tha mi a' faireachdainn cofhurtail còmhla riut",
      "chaidh a h-uile càil gu math", "chaidh a' choinneamh gu math",
      "tha thu coibhneil", "tha thu laghach",
      "duine laghach a th' annad", "duine coibhneil a th' annad",
      "bha spòrs agam còmhla riut", "bha deagh ùine agam còmhla riut",
      "bha an fheasgar laghach", "bha a' choinneamh laghach",
      "tha mi toilichte gun do choinnich sinn",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "chan eil dad againn ann an cumantas",
      "chan eil mòran againn ann an cumantas",
      "chan eil ceimigeachd ann eadarainn", "tha a' cheimigeachd a dhìth",
      "cha robh sinn a' faighinn air adhart",
      "chan e mo sheòrsa a th' annad",
      "cha do chòrd a' choinneamh rium", "cha robh a' choinneamh math",
      "chan eil mi toilichte gun do choinnich mi riut",
      "tha e doirbh bruidhinn riut", "tha thu mì-mhodhail",
      "bha thu mì-mhodhail", "cha robh a' choinneamh sgoinneil",
      "cha deach a' choinneamh gu math", "bha mi mì-chofhurtail",
      "bha mi a' faireachdainn mì-chofhurtail",
      "chan eil mi a' faireachdainn cofhurtail còmhla riut",
      "bha a' choinneamh uabhasach", "bha an còmhradh uabhasach",
      "bha a' choinneamh leamh", "bha an còmhradh leamh",
      "bha a' choinneamh neònach", "bha an àile mì-chofhurtail",
      "bha an àile neònach", "bha a' choinneamh meadhanach",
      "bha a' choinneamh àbhaisteach", "cha do chòrd an còmhradh rium",
      "tha e doirbh bruidhinn ribh", "chan eil thu mar an seòrsa agam",
      "bha an fheasgar uabhasach", "bha an fheasgar leamh",
      "cha robh an còmhradh math",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "tha mi ag iarraidh coinneachadh riut a-rithist",
      "bu mhath leam coinneachadh riut a-rithist",
      "tha mi ag iarraidh d' fhaicinn a-rithist",
      "bu mhath leam ana fhaicinn a-rithist",
      "tha mi ag iarraidh coinneachadh ri ana a-rithist",
      "bu mhath leam coinneachadh ri ana maria a-rithist",
      "bu mhath leam ana maria fhaicinn a-rithist",
      "an dòchas gun coinnich sinn a-rithist",
      "coinnichidh sinn a-rithist", "coinnichidh sinn a-rithist gu luath",
      "tha mi ag iarraidh bruidhinn riut a-rithist",
      "bu mhath leam alpha-beta fhaicinn a-rithist",
      "bha a' choinneamh sgoinneil, tha mi ag iarraidh coinneachadh riut a-rithist",
      "bu mhath leam marko fhaicinn a-rithist",
      "tha mi ag iarraidh coinneachadh ri marko a-rithist",
      "chan eil mi cinnteach, ach tha mi ag iarraidh coinneachadh riut a-rithist",
      "tapadh leat gu mòr, tha mi ag iarraidh coinneachadh riut a-rithist",
      "bu mhath leam ana fhaicinn a-rithist gu luath",
      "chì mi thu a-rithist",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "chan eil mi ag iarraidh coinneachadh riut a-rithist",
      "chan eil mi ag iarraidh d' fhaicinn a-rithist",
      "chan eil ùidh agam ann a bhith a' coinneachadh riut a-rithist",
      "chan eil mi ag iarraidh coinneachadh ribh a-rithist",
      "aon uair gu leòr", "chan eil feum air coinneamh eile",
      "chan  eil mi ag iarraidh coinneachadh riut a-rithist",
      "chaidh a h-uile càil gu math, ach chan eil mi ag iarraidh coinneachadh riut a-rithist",
      "chan eil mi ag iarraidh coinneachadh riut a-rithist gu luath",
      "chan eil  ùidh agam ann a bhith a' coinneachadh riut a-rithist",
      "bha a' choinneamh sgoinneil, ach chan eil mi ag iarraidh coinneachadh riut a-rithist",
      "chan eil dad againn ann an cumantas, chan eil mi ag iarraidh coinneachadh riut a-rithist",
      "chan eil ùidh agam ann a bhith a' coinneachadh ribh a-rithist",
      "chan eil mi ag iarraidh d' fhaicinn a-rithist gu luath",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh ana fhaicinn a-rithist", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh ana fhaicinn a-rithist", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh marko fhaicinn a-rithist", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh coinneachadh ri ana a-rithist", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh coinneachadh ri ana maria a-rithist", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh ana maria fhaicinn a-rithist", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh ana maria fhaicinn a-rithist", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("chan eil ùidh agam ann a bhith a' coinneachadh ri ana a-rithist", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("chan eil ùidh agam ann a bhith a' coinneachadh ri ana a-rithist", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh josé fhaicinn a-rithist", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh josé fhaicinn a-rithist", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh josé fhaicinn a-rithist", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh robin fhaicinn a-rithist", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh robin fhaicinn a-rithist", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh jon fhaicinn a-rithist", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("bu mhath leam ana fhaicinn a-rithist", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh am film fhaicinn a-rithist", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh mo bhràthair fhaicinn a-rithist", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh coinneachadh riut a-rithist", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh marko fhaicinn a-rithist", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("chan eil mi cinnteach, bu mhath leam ana fhaicinn a-rithist", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh alpha-beta fhaicinn a-rithist", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh alpha-beta fhaicinn a-rithist", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh alpha-beta fhaicinn a-rithist", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh coinneachadh ri alpha-beta a-rithist", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh coinneachadh ri alpha-beta a-rithist", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("chan eil  mi ag iarraidh ana fhaicinn a-rithist", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh mo phiuthar fhaicinn a-rithist", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh ana fhaicinn a-rithist", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh coinneachadh ri ana maria a-rithist", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh mo bhràthair fhaicinn a-rithist", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("chan eil mi ag iarraidh ana fhaicinn a-rithist gu luath", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["tapadh leat", "neutral", false],
      ["tapadh leibh", "neutral", false],
      ["mòran taing", "neutral", false],
      ["tapadh leat a-rithist", "neutral", false],
      ["a-rithist tapadh leat", "neutral", false],
      ["chan eil mi cinnteach, tha mi ag iarraidh coinneachadh riut a-rithist", "neutral", false],
      ["'s dòcha gun coinnich sinn a-rithist", "neutral", false],
      ["chan eil mi cinnteach, bu mhath leam ana fhaicinn a-rithist", "neutral", false],
      ["tha mi ag iarraidh coinneachadh riut a-rithist, ach chan eil mi cinnteach", "neutral", false],
      ["chan eil mi cinnteach, ach tha mi ag iarraidh coinneachadh riut a-rithist", "neutral", true],
      ["chan eil mi cinnteach, ach bu mhath leam ana fhaicinn a-rithist", "neutral", true],
      ["bha am film sgoinneil", "neutral", false],
      ["bha am film leamh", "neutral", false],
      ["bha am film uabhasach", "neutral", false],
      ["bha an cofaidh math", "neutral", false],
      ["bha an cofaidh uabhasach", "neutral", false],
      ["bha am biadh math", "neutral", false],
      ["bha am biadh uabhasach", "neutral", false],
      ["bha an ceòl sgoinneil", "neutral", false],
      ["bha an aimsir uabhasach", "neutral", false],
      ["bha an t-àite sgoinneil", "neutral", false],
      ["bha an luchd-obrach coibhneil", "neutral", false],
      ["bha an luchd-obrach mì-mhodhail", "neutral", false],
      ["bha an cathair mì-chofhurtail", "neutral", false],
      ["bha an ceòl leamh", "neutral", false],
      ["is toil leam an cofaidh", "neutral", false],
      ["chan eil an cofaidh a' còrdadh rium", "neutral", false],
      ["is toil leam am film", "neutral", false],
      ["is toil leam an ceòl", "neutral", false],
      ["chan eil am film a' còrdadh rium", "neutral", false],
      ["bu mhath leam am film fhaicinn a-rithist", "neutral", false],
      ["bu mhath leam an ceòl a chluinntinn a-rithist", "neutral", false],
      ["bu mhath leam mo bhràthair fhaicinn a-rithist", "neutral", false],
      ["bu mhath leam mo phiuthar fhaicinn a-rithist", "neutral", false],
      ["chan eil mi ag iarraidh mo bhràthair fhaicinn a-rithist", "neutral", false],
      ["chan eil mi ag iarraidh mo phiuthar fhaicinn a-rithist", "neutral", false],
      ["cha robh a' choinneamh leamh", "neutral", false],
      ["cha robh an còmhradh leamh", "neutral", false],
      ["chan eil thu mì-mhodhail", "neutral", false],
      ["cha robh a' choinneamh neònach", "neutral", false],
      ["cha robh a' choinneamh uabhasach", "neutral", false],
      ["cha robh mi mì-chofhurtail", "neutral", false],
      ["tha mi sgìth", "neutral", false],
      ["tha an t-acras orm", "neutral", false],
      ["tha mi ag obair a-màireach", "neutral", false],
      ["chì mi thu a-màireach", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
