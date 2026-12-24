import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Navajo counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "ayóo nizhóní",
      "nizhóní",
      "nihił nizhóní",
      "saad shił nizhóní",
      "saad ayóo shił nizhóní",
      "shił nizhóní",
      "ayóo shił nizhóní",
      "asdzáán ayóo nizhóní",
      "asdzáán nizhóní",
      "asdzáán bił hózhó",
      "asdzáán ayóo bił hózhó",
      "ayóo nizhóní, shił nizhóní",
      "nihił nizhóní, saad shił nizhóní",
      "asdzáán bił hózhó, shił nizhóní",
      "asdzáán ayóo nizhóní, nihił nizhóní",
      "nizhóní, ayóo nizhóní",
      "ayóo nizhóní, ayóo shił nizhóní",
      "saad shił nizhóní, asdzáán bił hózhó",
      "asdzáán ayóo nizhóní, shił nizhóní",
      "shił nizhóní, nizhóní",
      "ayóo shił nizhóní, asdzáán ayóo nizhóní",
      "asdzáán bił hózhó",
      "asdzáán ayóo bił hózhó",
      "t'áá íiyisíí nizhóní",
      "asdzáán t'áá íiyisíí nizhóní",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "diné ádin",
      "diné áłts'íísí",
      "saad doo shił nizhóní da",
      "doo nizhóní da",
      "asdzáán doo nizhóní da",
      "doo shił nizhóní da",
      "asdzáán ayóo doo nizhóní da",
      "doo shił yá'át'ééh da",
      "ayóo doo shił yá'át'ééh da",
      "deesdoi",
      "ayóo deesdoi",
      "áłts'íísí nizhóní",
      "doo nihił nizhóní da",
      "ayóo doo nizhóní da",
      "doo nizhóní da, doo shił yá'át'ééh da",
      "diné ádin, saad doo shił nizhóní da",
      "ayóo doo shił yá'át'ééh da, doo shił yá'át'ééh da",
      "asdzáán ayóo doo nizhóní da, doo shił nizhóní da",
      "áłts'íísí nizhóní, diné áłts'íísí",
      "doo shił yá'át'ééh da, diné ádin",
      "ayóo doo nizhóní da, asdzáán doo nizhóní da",
      "deesdoi, saad doo shił nizhóní da",
      "asdzáán doo nizhóní da, doo shił nizhóní da",
      "doo shił yá'át'ééh da, asdzáán doo nizhóní da",
      "áłts'íísí nizhóní, saad doo shił nizhóní da",
      "doo shił yá'át'ééh da, doo shił nizhóní da",
      "ayóo doo shił yá'át'ééh da, asdzáán doo nizhóní da",
      "ayóo doo shił yá'át'ééh da, diné ádin",
      "doo nihił nizhóní da, diné ádin",
      "ayóo deesdoi, diné áłts'íísí",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "t'áá hwó'ají t'éego",
      "nááná nisin",
      "ana t'áá hwó'ají t'éego",
      "ana marie t'áá hwó'ají t'éego",
      "ana bił saad nááná nisin",
      "ana marie bił saad nááná nisin",
      "nááná nisin",
      "alpha-beta t'áá hwó'ají t'éego",
      "ayóo nizhóní, t'áá hwó'ají t'éego",
      "marko t'áá hwó'ají t'éego",
      "marko bił saad nááná nisin",
      "doo ndiists'a' da, ndi t'áá hwó'ají t'éego",
      "hágoónee', t'áá hwó'ají t'éego",
      "asdzáán bił saad nááná nisin",
      "asdzáán bił saad nááná nisin",
      "ayóo nizhóní, t'áá hwó'ají t'éego",
      "nihił nizhóní, t'áá hwó'ají t'éego",
      "josé t'áá hwó'ají t'éego",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "doo t'áá hwó'ají t'éego da",
      "doo t'áá hwó'ají t'éego da",
      "doo nááná nisin da",
      "ayóo doo nisin da",
      "doo nááná nisin da",
      "doo  t'áá hwó'ají t'éego da",
      "ayóo nizhóní, ndi doo t'áá hwó'ají t'éego da",
      "doo asdzáán bił saad nááná nisin da",
      "doo  nááná nisin da",
      "ayóo nizhóní, ndi doo t'áá hwó'ají t'éego da",
      "diné ádin, doo t'áá hwó'ají t'éego da",
      "doo asdzáán t'áá hwó'ají t'éego da",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("doo ana t'áá hwó'ají t'éego da", ["Ana"]), "doo ana t'áá hwó'ají t'éego da").toBe(true);
    expect(againDeclineForCounterpart("doo ana t'áá hwó'ají t'éego da", ["Marko"]), "doo ana t'áá hwó'ají t'éego da").toBe(false);
    expect(againDeclineForCounterpart("doo marko t'áá hwó'ají t'éego da", ["Marko"]), "doo marko t'áá hwó'ají t'éego da").toBe(true);
    expect(againDeclineForCounterpart("doo ana bił saad nááná nisin da", ["Ana"]), "doo ana bił saad nááná nisin da").toBe(true);
    expect(againDeclineForCounterpart("doo ana marie t'áá hwó'ají t'éego da", ["Ana Marie"]), "doo ana marie t'áá hwó'ají t'éego da").toBe(true);
    expect(againDeclineForCounterpart("doo ana marie bił saad nááná nisin da", ["Ana Marie"]), "doo ana marie bił saad nááná nisin da").toBe(true);
    expect(againDeclineForCounterpart("doo ana marie bił saad nááná nisin da", ["Ana"]), "doo ana marie bił saad nááná nisin da").toBe(false);
    expect(againDeclineForCounterpart("doo marko bił saad nááná nisin da", ["Marko"]), "doo marko bił saad nááná nisin da").toBe(true);
    expect(againDeclineForCounterpart("doo ana bił saad nááná nisin da", ["Marko"]), "doo ana bił saad nááná nisin da").toBe(false);
    expect(againDeclineForCounterpart("doo josé t'áá hwó'ají t'éego da", ["José"]), "doo josé t'áá hwó'ají t'éego da").toBe(true);
    expect(againDeclineForCounterpart("doo josé t'áá hwó'ají t'éego da", ["Jos"]), "doo josé t'áá hwó'ají t'éego da").toBe(false);
    expect(againDeclineForCounterpart("doo josé t'áá hwó'ají t'éego da", ["José"]), "doo josé t'áá hwó'ají t'éego da").toBe(true);
    expect(againDeclineForCounterpart("doo robin t'áá hwó'ají t'éego da", ["Robin"]), "doo robin t'áá hwó'ají t'éego da").toBe(true);
    expect(againDeclineForCounterpart("doo robin t'áá hwó'ají t'éego da", ["Rob"]), "doo robin t'áá hwó'ají t'éego da").toBe(false);
    expect(againDeclineForCounterpart("doo jon t'áá hwó'ají t'éego da", ["Jo"]), "doo jon t'áá hwó'ají t'éego da").toBe(false);
    expect(againDeclineForCounterpart("ana t'áá hwó'ají t'éego", ["Ana"]), "ana t'áá hwó'ají t'éego").toBe(false);
    expect(againDeclineForCounterpart("doo bizaad t'áá hwó'ají t'éego da", ["Ana"]), "doo bizaad t'áá hwó'ají t'éego da").toBe(false);
    expect(againDeclineForCounterpart("doo shimá t'áá hwó'ají t'éego da", ["Ana"]), "doo shimá t'áá hwó'ají t'éego da").toBe(false);
    expect(againDeclineForCounterpart("doo t'áá hwó'ají t'éego da", ["Ana"]), "doo t'áá hwó'ají t'éego da").toBe(true);
    expect(againDeclineForCounterpart("doo marko t'áá hwó'ají t'éego da", ["Ana"]), "doo marko t'áá hwó'ají t'éego da").toBe(false);
    expect(againDeclineForCounterpart("doo ndiists'a' da, ana t'áá hwó'ají t'éego", ["Ana"]), "doo ndiists'a' da, ana t'áá hwó'ají t'éego").toBe(false);
    expect(againDeclineForCounterpart("doo alpha-beta t'áá hwó'ají t'éego da", ["Alpha-Beta"]), "doo alpha-beta t'áá hwó'ají t'éego da").toBe(true);
    expect(againDeclineForCounterpart("doo alpha-beta t'áá hwó'ají t'éego da", ["Beta"]), "doo alpha-beta t'áá hwó'ají t'éego da").toBe(false);
    expect(againDeclineForCounterpart("doo alpha-beta t'áá hwó'ají t'éego da", ["Alpha"]), "doo alpha-beta t'áá hwó'ají t'éego da").toBe(false);
    expect(againDeclineForCounterpart("doo alpha-beta bił saad nááná nisin da", ["Alpha-Beta"]), "doo alpha-beta bił saad nááná nisin da").toBe(true);
    expect(againDeclineForCounterpart("doo alpha-beta bił saad nááná nisin da", ["Beta"]), "doo alpha-beta bił saad nááná nisin da").toBe(false);
    expect(againDeclineForCounterpart("doo  ana t'áá hwó'ají t'éego da", ["Ana"]), "doo  ana t'áá hwó'ají t'éego da").toBe(true);
    expect(againDeclineForCounterpart("doo shimá bił saad nááná nisin da", ["Ana"]), "doo shimá bił saad nááná nisin da").toBe(false);
    expect(againDeclineForCounterpart("doo ana t'áá hwó'ají t'éego da", ["Ana", "Marko"]), "doo ana t'áá hwó'ají t'éego da").toBe(true);
    expect(againDeclineForCounterpart("doo ana marie t'áá hwó'ají t'éego da", ["Ana"]), "doo ana marie t'áá hwó'ají t'éego da").toBe(false);
    expect(againDeclineForCounterpart("doo shizhé'é t'áá hwó'ají t'éego da", ["Marko"]), "doo shizhé'é t'áá hwó'ají t'éego da").toBe(false);
    expect(againDeclineForCounterpart("doo josé bił saad nááná nisin da", ["José"]), "doo josé bił saad nááná nisin da").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["hágoónee'", "neutral", false],
      ["hágoónee'", "neutral", false],
      ["t'áá íiyisíí ahéhee', hágoónee'", "neutral", false],
      ["hágoónee', ayóo nizhóní", "positive", false],
      ["doo ndiists'a' da, t'áá hwó'ají t'éego", "neutral", false],
      ["doo ndiists'a' da ana t'áá hwó'ají t'éego", "neutral", false],
      ["doo ndiists'a' da, ana t'áá hwó'ají t'éego", "neutral", false],
      ["t'áá hwó'ají t'éego, ndi doo ndiists'a' da", "neutral", false],
      ["doo ndiists'a' da, ndi t'áá hwó'ají t'éego", "neutral", true],
      ["doo ndiists'a' da, ndi ana t'áá hwó'ají t'éego", "neutral", true],
      ["bizaad nizhóní", "neutral", false],
      ["bizaad bił hózhó", "neutral", false],
      ["bizaad doo nizhóní da", "neutral", false],
      ["bizaad ayóo nizhóní", "neutral", false],
      ["ch'iyaán nizhóní", "neutral", false],
      ["ch'iyaán doo nizhóní da", "neutral", false],
      ["tł'éhonaa'éí ayóo nizhóní", "neutral", false],
      ["tł'éhonaa'éí doo nizhóní da", "neutral", false],
      ["ch'ilátah hózhóón nizhóní", "neutral", false],
      ["tł'éhonaa'éí doo nizhóní da", "neutral", false],
      ["hooghan nizhóní", "neutral", false],
      ["asdzáán ch'iyaán hooghan nizhóní", "neutral", false],
      ["asdzáán ch'iyaán hooghan doo nizhóní da", "neutral", false],
      ["ch'ilátah hózhóón doo nizhóní da", "neutral", false],
      ["ch'iyaán nizhóní", "neutral", false],
      ["bizaad nizhóní", "neutral", false],
      ["ch'ilátah hózhóón nizhóní", "neutral", false],
      ["ch'iyaán doo nizhóní da", "neutral", false],
      ["ch'ilátah hózhóón doo nizhóní da", "neutral", false],
      ["tł'éhonaa'éí doo nizhóní da", "neutral", false],
      ["bizaad t'áá hwó'ají t'éego", "neutral", false],
      ["ch'ilátah hózhóón bił saad nááná nisin", "neutral", false],
      ["shimá t'áá hwó'ají t'éego", "neutral", false],
      ["shizhé'é t'áá hwó'ají t'éego", "neutral", false],
      ["doo shimá t'áá hwó'ají t'éego da", "neutral", false],
      ["doo shimá bił saad nááná nisin da", "neutral", false],
      ["doo deesdoi da", "neutral", false],
      ["doo áłts'íísí da", "neutral", false],
      ["yá'át'ééh abíní", "neutral", false],
      ["abíní hooghan", "neutral", false],
      ["yá'át'ééh", "neutral", false],
      ["nizhónígo ałhééhosiilzįįd", "neutral", false],
      ["yiską́ągo índa", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
