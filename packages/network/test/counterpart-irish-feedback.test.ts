import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Irish counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "bhí sé go hiontach", "bhí an comhrá iontach",
      "bhí am iontach againn", "bhí am maith againn",
      "chuamar go maith le chéile", "réitímid go maith le chéile",
      "bhain mé an-taitneamh as", "thaitin sé go mór liom",
      "thaitin an comhrá liom", "bhí an comhrá éasca",
      "bhí sé éasca labhairt leis", "bhí sé éasca labhairt léi",
      "bhí an-chraic againn", "bhí craic mhaith againn",
      "bhí sé go maith", "chuaigh sé go maith",
      "d'éirigh go maith linn", "bhí sé an-deas",
      "bhí sí an-deas", "bhí sé cineálta",
      "bhí sí cineálta", "bhí sé greannmhar",
      "bhí sí greannmhar", "is duine deas é",
      "is duine deas í", "bhí an comhrá go hiontach",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "ní raibh aon rud i bpáirt againn", "ní raibh mórán i bpáirt againn",
      "ní raibh mórán le rá againn", "ní raibh aon cheangal ann",
      "ní raibh ceangal ar bith ann", "ní raibh aon cheangal eadrainn",
      "ní hé mo chineál é", "ní hí mo chineál í",
      "níor thaitin sé liom", "níor bhain mé taitneamh as",
      "níor thaitin an comhrá liom", "bhí sé míchúirtéiseach",
      "bhí sí míchúirtéiseach", "bhí sé drochbhéasach",
      "bhí sí drochbhéasach", "ní raibh sé go hiontach",
      "ní raibh sé go maith", "mhothaigh mé míchompordach",
      "bhraith mé míchompordach", "bhí mé míchompordach",
      "bhí sé uafásach", "bhí sé go dona",
      "bhí an comhrá leadránach", "bhí sé leadránach",
      "bhí sé an-leadránach", "bhí sé ciotach",
      "bhí sé aisteach", "bhí an t-atmaisféar aisteach",
      "bhí sé measartha",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "ba mhaith liom bualadh arís", "ba bhreá liom bualadh arís",
      "ba mhaith liom bualadh leat arís", "ba bhreá liom bualadh leat arís",
      "ba mhaith liom bualadh le ana arís", "ba mhaith liom bualadh le ana maria arís",
      "ba mhaith liom bualadh arís le ana", "ba mhaith liom tú a fheiceáil arís",
      "ba mhaith liom ana a fheiceáil arís", "tá súil agam go mbuailfimid arís",
      "buailimis arís", "ba mhaith liom labhairt arís",
      "ba mhaith liom labhairt leat arís", "ba mhaith liom bualadh le alpha-beta arís",
      "bhí sé go hiontach, ba mhaith liom bualadh arís",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "níor mhaith liom bualadh arís", "níl mé ag iarraidh bualadh arís",
      "b'fhearr liom gan bualadh arís", "níl fonn orm bualadh arís",
      "níl aon fonn orm bualadh arís", "níor mhaith liom bualadh leat arís",
      "níor mhaith liom bualadh arís le leat", "níor mhaith liom tú a fheiceáil arís",
      "is leor uair amháin", "uair amháin go leor",
      "ní gá bualadh arís", "níor  mhaith liom bualadh arís",
      "bhí sé go maith ach níor mhaith liom bualadh arís",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("níor mhaith liom bualadh le ana arís", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh le ana arís", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh le marko arís", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh arís le ana", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("níl mé ag iarraidh bualadh le ana arís", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("b'fhearr liom gan bualadh le ana arís", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("níl fonn orm bualadh le ana arís", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("níor mhaith liom ana a fheiceáil arís", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("níor mhaith liom ana a fheiceáil arís", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh le ana maria arís", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh le ana maria arís", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh le josé arís", ["Jos\u00e9"])).toBe(true);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh le josé arís", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh le jose\u0301 arís", ["Jos\u00e9"])).toBe(true);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh le robin arís", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh le robin arís", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh le jon arís", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("ba mhaith liom bualadh le ana arís", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("ba mhaith liom an scannán a fheiceáil arís", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh le mo dheartháir arís", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh leat arís", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh le marko arís", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("níl mé cinnte, ba mhaith liom bualadh le ana arís", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh le alpha-beta arís", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh le alpha-beta arís", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh le alpha-beta arís", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh arís le alpha-beta", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("níor mhaith liom bualadh arís le alpha-beta", ["Beta"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["go raibh maith agat", "neutral", false],
      ["go raibh míle maith agat", "neutral", false],
      ["go raibh maith agat arís", "neutral", false],
      ["míle buíochas", "neutral", false],
      ["níl mé cinnte, ba mhaith liom bualadh arís", "neutral", false],
      ["níl mé go hiomlán cinnte, ba mhaith liom bualadh arís", "neutral", false],
      ["b'fhéidir go mbuailfimid arís", "neutral", false],
      ["b'fhéidir, ba mhaith liom bualadh arís", "neutral", false],
      ["níl mé cinnte faoi bualadh arís", "neutral", false],
      ["níl mé cinnte, ba mhaith liom bualadh le ana arís", "neutral", false],
      ["ba mhaith liom bualadh arís, ach níl mé cinnte", "neutral", false],
      ["níl mé cinnte, ach ba mhaith liom bualadh arís", "neutral", true],
      ["níl mé cinnte, ach ba mhaith liom bualadh le ana arís", "neutral", true],
      ["bhí an scannán go hiontach", "neutral", false],
      ["bhí an scannán leadránach", "neutral", false],
      ["bhí an caife go maith", "neutral", false],
      ["bhí an caife go dona", "neutral", false],
      ["bhí an bia go maith", "neutral", false],
      ["bhí an ceol go hiontach", "neutral", false],
      ["bhí an aimsir go dona", "neutral", false],
      ["bhí an áit go deas", "neutral", false],
      ["bhí an fhoireann cineálta", "neutral", false],
      ["bhí an fhoireann míchúirtéiseach", "neutral", false],
      ["bhí an fhoireann drochbhéasach", "neutral", false],
      ["bhí an chathaoir crua", "neutral", false],
      ["thaitin an caife liom", "neutral", false],
      ["níor thaitin an caife liom", "neutral", false],
      ["thaitin an scannán liom", "neutral", false],
      ["thaitin an ceol liom", "neutral", false],
      ["ba mhaith liom an scannán a fheiceáil arís", "neutral", false],
      ["ba mhaith liom bualadh le mo dheartháir arís", "neutral", false],
      ["ba mhaith liom bualadh le mo dheirfiúr arís", "neutral", false],
      ["níor mhaith liom bualadh le mo dheartháir arís", "neutral", false],
      ["níor mhaith liom bualadh arís le mo dheirfiúr", "neutral", false],
      ["ní raibh sé leadránach", "neutral", false],
      ["ní raibh sé ciotach", "neutral", false],
      ["ní raibh sé drochbhéasach", "neutral", false],
      ["ní raibh sé aisteach", "neutral", false],
      ["ní raibh sé uafásach", "neutral", false],
      ["bhí mé tuirseach", "neutral", false],
      ["bhí ocras orm", "neutral", false],
      ["tá obair agam amárach", "neutral", false],
      ["buailfimid amárach", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
