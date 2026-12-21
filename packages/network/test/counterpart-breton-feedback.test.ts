import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Breton counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "brav e oa an emgav", "plijus e oa an emgav",
      "plijus-kenañ e oa ar gaoz", "dispar e oa an emgav",
      "dreist e oa an emgav", "dudius e oa an emgav",
      "plijet on bet gant an emgav", "plijet-kenañ on bet gant ar gaoz",
      "tremenet em eus ur mare brav ganeoc'h", "en em glevout mat a reomp",
      "mat-kenañ en em glevomp", "kalz traoù hon eus e boutin",
      "aes eo kaozeal ganeoc'h", "aes eo kaozeal ganit",
      "laouen on da vezañ graet anaoudegezh ganeoc'h",
      "en em santout mat a ran ganeoc'h", "mat eo aet pep tra",
      "mat-kenañ eo aet an emgav", "jentil-kenañ oc'h",
      "un den dispar oc'h", "hegarat-kenañ oc'h",
      "dudius-kenañ oc'h", "brav e oa an abardaez",
      "plijus e oa an abardaez",
      "laouen-kenañ on da vezañ graet anaoudegezh ganit",
      "ur mare brav em eus tremenet ganit",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "n'hon eus netra e boutin", "nebeut a draoù hon eus e boutin",
      "n'hon eus ket kalz e boutin", "n'eus ket a gimiezh etrezomp",
      "ar gimiezh a vank", "ne glotomp ket an eil gant egile",
      "n'oc'h ket ma doare", "n'eo ket ma doare",
      "n'on ket bet plijet gant an emgav", "ne oa ket plijus an emgav",
      "n'on ket laouen da vezañ graet anaoudegezh ganeoc'h",
      "ne en em glevomp ket mat", "diaes e oa kaozeal ganeoc'h",
      "dichek oc'h", "dichek e oa",
      "en em santet on diaes", "en em santet on diaes-kenañ",
      "ne en em santan ket mat ganeoc'h", "terrubl e oa an emgav",
      "terrubl-kenañ e oa an emgav", "terrubl e oa ar gaoz",
      "skuizhus e oa an emgav", "skuizhus e oa ar gaoz",
      "diaes-kenañ e oa an emgav", "diaes e oa an aergelc'h",
      "souezhus e oa an aergelc'h", "iskis e oa an emgav",
      "etre daou e oa an emgav", "ordiner e oa an emgav",
      "boutin e oa an emgav", "ne oa ket dispar an emgav",
      "n'eo ket aet mat an emgav",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "c'hoant am eus d'en em welout en-dro",
      "c'hoant am eus d'en em gavout en-dro",
      "c'hoant am eus da welout ac'hanoc'h en-dro",
      "c'hoant am eus da welout ana en-dro",
      "c'hoant am eus d'en em gavout gant ana en-dro",
      "c'hoant am eus da welout ana maria en-dro",
      "c'hoant am eus d'en em gavout gant ana maria en-dro",
      "karout a rafen en em welout en-dro",
      "emichañs en em welimp en-dro", "en em welimp en-dro",
      "en em welimp en-dro buan",
      "c'hoant am eus da gaozeal ganeoc'h en-dro",
      "c'hoant am eus da welout alpha-beta en-dro",
      "dispar e oa an emgav, c'hoant am eus d'en em welout en-dro",
      "c'hoant am eus da welout marko en-dro",
      "c'hoant am eus d'en em gavout gant marko en-dro",
      "n'on ket sur, met c'hoant am eus d'en em welout en-dro",
      "trugarez vras, c'hoant am eus d'en em welout en-dro",
      "c'hoant am eus da welout ana en-dro buan",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "n'am eus ket c'hoant d'en em welout en-dro",
      "n'am eus ket c'hoant d'en em gavout en-dro",
      "n'am eus ket c'hoant da welout ac'hanoc'h en-dro",
      "n'on ket dedennet gant en em welout en-dro",
      "n'on ket dedennet gant gwelout ac'hanoc'h en-dro",
      "ur wech a-walc'h eo", "n'eo ket ret un eil emgav",
      "n'am  eus ket c'hoant d'en em welout en-dro",
      "mat eo aet pep tra, met n'am eus ket c'hoant d'en em welout en-dro",
      "n'am eus ket c'hoant d'en em welout en-dro buan",
      "n'on  ket dedennet gant en em welout en-dro",
      "dispar e oa an emgav, met n'am eus ket c'hoant d'en em welout en-dro",
      "n'hon eus netra e boutin, n'am eus ket c'hoant d'en em welout en-dro",
      "n'on ket dedennet gant en em welout en-dro buan",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout ana en-dro", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout ana en-dro", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout marko en-dro", ["Marko"])).toBe(true);
    expect(againDeclineForCounterpart("n'on ket dedennet gant gwelout ana en-dro", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("n'on ket dedennet gant gwelout ana maria en-dro", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout ana maria en-dro", ["Ana Maria"])).toBe(true);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout ana maria en-dro", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant d'en em gavout gant ana en-dro", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant d'en em gavout gant ana en-dro", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout josé en-dro", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout josé en-dro", ["Jos"])).toBe(false);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout josé en-dro", ["José"])).toBe(true);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout robin en-dro", ["Robin"])).toBe(true);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout robin en-dro", ["Rob"])).toBe(false);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout jon en-dro", ["Jo"])).toBe(false);
    expect(againDeclineForCounterpart("c'hoant am eus da welout ana en-dro", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout ar film en-dro", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout ma breur en-dro", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant d'en em welout en-dro", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout marko en-dro", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("n'on ket sur, c'hoant am eus da welout ana en-dro", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout alpha-beta en-dro", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout alpha-beta en-dro", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout alpha-beta en-dro", ["Alpha"])).toBe(false);
    expect(againDeclineForCounterpart("n'on ket dedennet gant gwelout alpha-beta en-dro", ["Alpha-Beta"])).toBe(true);
    expect(againDeclineForCounterpart("n'on ket dedennet gant gwelout alpha-beta en-dro", ["Beta"])).toBe(false);
    expect(againDeclineForCounterpart("n'am  eus ket c'hoant da welout ana en-dro", ["Ana"])).toBe(true);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout ma c'hoar en-dro", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout ana en-dro", ["Ana", "Marko"])).toBe(true);
    expect(againDeclineForCounterpart("n'on ket dedennet gant gwelout ana maria en-dro", ["Ana"])).toBe(false);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout ma breur en-dro", ["Marko"])).toBe(false);
    expect(againDeclineForCounterpart("n'am eus ket c'hoant da welout ana en-dro buan", ["Ana"])).toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["trugarez", "neutral", false],
      ["trugarez vras", "neutral", false],
      ["mil trugarez", "neutral", false],
      ["trugarez en-dro", "neutral", false],
      ["en-dro trugarez", "neutral", false],
      ["n'on ket sur, c'hoant am eus d'en em welout en-dro", "neutral", false],
      ["marteze en em welimp en-dro", "neutral", false],
      ["n'on ket sur, c'hoant am eus da welout ana en-dro", "neutral", false],
      ["c'hoant am eus d'en em welout en-dro, met n'on ket sur", "neutral", false],
      ["n'on ket sur, met c'hoant am eus d'en em welout en-dro", "neutral", true],
      ["n'on ket sur, met c'hoant am eus da welout ana en-dro", "neutral", true],
      ["brav e oa ar film", "neutral", false],
      ["skuizhus e oa ar film", "neutral", false],
      ["plijus e oa ar film", "neutral", false],
      ["terrubl e oa ar film", "neutral", false],
      ["mat e oa ar c'hafe", "neutral", false],
      ["terrubl e oa ar c'hafe", "neutral", false],
      ["mat e oa ar boued", "neutral", false],
      ["terrubl e oa ar boued", "neutral", false],
      ["brav e oa ar sonerezh", "neutral", false],
      ["terrubl e oa an amzer", "neutral", false],
      ["brav e oa al lec'h", "neutral", false],
      ["jentil e oa an implijidi", "neutral", false],
      ["dichek e oa an implijidi", "neutral", false],
      ["diaes e oa ar gador", "neutral", false],
      ["plijout a ra din ar c'hafe", "neutral", false],
      ["ne blij ket din ar c'hafe", "neutral", false],
      ["plijout a ra din ar film", "neutral", false],
      ["plijout a ra din ar sonerezh", "neutral", false],
      ["ne blij ket din ar film", "neutral", false],
      ["c'hoant am eus da welout ar film en-dro", "neutral", false],
      ["c'hoant am eus da selaou ar sonerezh en-dro", "neutral", false],
      ["c'hoant am eus da welout ma breur en-dro", "neutral", false],
      ["c'hoant am eus da welout ma c'hoar en-dro", "neutral", false],
      ["n'am eus ket c'hoant da welout ma breur en-dro", "neutral", false],
      ["n'am eus ket c'hoant da welout ma c'hoar en-dro", "neutral", false],
      ["ne oa ket skuizhus an emgav", "neutral", false],
      ["ne oa ket skuizhus ar gaoz", "neutral", false],
      ["n'oc'h ket dichek", "neutral", false],
      ["ne oa ket iskis an emgav", "neutral", false],
      ["ne oa ket terrubl an emgav", "neutral", false],
      ["ne oa ket diaes an emgav", "neutral", false],
      ["skuizh on", "neutral", false],
      ["naon am eus", "neutral", false],
      ["labourat a ran warc'hoazh", "neutral", false],
      ["en em welimp warc'hoazh", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
