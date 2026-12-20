import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Hungarian counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "nagyon tetszett", "a találkozás nagyszerű volt",
      "a találkozás nagyon jó volt", "a beszélgetés érdekes volt",
      "nagyon jó volt", "nagyszerű volt",
      "összepasszolunk", "megvolt a kémia közöttünk",
      // Chemistry with the particle separated: "köztünk" /
      // "közöttünk" between the verb and "a kémia".
      "megvolt köztünk a kémia", "megvolt közöttünk a kémia",
      "volt köztünk kémia", "kémia volt köztünk",
      "könnyű beszélgetni vele", "sokat nevettünk",
      "jól éreztük magunkat", "sok közös van bennünk",
      "ő nagyon kedves", "ő nagyon vicces",
      "ő nagyon érdekes", "örülök, hogy megismertem",
      "örültem a találkozásnak", "minden jól ment",
      "jól szórakoztunk", "nagyon szórakoztató volt",
      "tetszett a találkozás", "az este nagyszerű volt",
      "ő nagyon szimpatikus", "nagyon jól éreztem magam",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "nem volt kémia közöttünk", "semmi kémia",
      "nem volt meg a kémia", "nem volt meg köztünk a kémia",
      "nem volt meg közöttünk a kémia", "nem volt köztünk kémia",
      "nem volt közöttünk kémia",
      "nem passzolunk össze", "nem jövünk ki egymással",
      "semmi közös nincs bennünk", "kevés közös van bennünk",
      "nem az én típusom", "nem nekem való",
      "nem tetszett", "nem tetszett a találkozás",
      "unalmas volt", "a beszélgetés unalmas volt",
      "ő nagyon unalmas", "kellemetlenül éreztem magam",
      "kellemetlen volt", "kínosan éreztem magam",
      "kínos volt", "ő nagyon udvariatlan volt",
      "udvariatlanul viselkedett", "ő nagyon hideg volt",
      "a találkozás borzalmas volt", "borzalmas volt",
      "ő nagyon furcsa", "furcsa volt a hangulat",
      "olyan semmilyen volt", "semmi különös",
      "minden rosszul ment", "nem volt szórakoztató",
      "kellemetlen élmény volt",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "szeretnék újra találkozni", "szeretnék megint találkozni",
      "szeretnék még egyszer találkozni", "szívesen találkoznék újra",
      "találkozzunk újra", "találkozzunk megint",
      "remélem, újra találkozunk", "újra találkozunk",
      "szeretném újra látni őt", "újra látnám",
      "nagyszerű volt, szeretnék újra találkozni",
      // "még egyszer" reaches every affirmative form "újra" does.
      "szívesen találkoznék még egyszer", "találkozzunk még egyszer",
      "remélem, még egyszer találkozunk", "szeretném még egyszer látni őt",
      "még egyszer látnám", "szeretnék  még  egyszer  találkozni",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "nem szeretnék újra találkozni", "nem szeretnék megint találkozni",
      "nem akarok újra találkozni", "nem szeretném újra látni őt",
      "nem szeretném megint látni", "egyszer elég volt",
      "nem látom értelmét, hogy újra találkozzunk",
      "nem szeretnék újra találkozni vele",
      // A negated "még egyszer" is a refusal, never a yes: the
      // affirmative cue was once the only one that knew the spelling.
      "nem szeretnék még egyszer találkozni",
      "nem akarok még egyszer találkozni",
      "nem szeretném még egyszer látni őt",
      "nem látom értelmét, hogy még egyszer találkozzunk",
      "nem  szeretnék még egyszer találkozni",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("nem szeretnék újra találkozni Máriával", ["Mária"])).toBe(true);
    expect(againDeclineForCounterpart("nem szeretnék újra találkozni Máriával", ["Péter"])).toBe(false);
    expect(againDeclineForCounterpart("nem szeretnék újra találkozni Péterrel", ["Péter"])).toBe(true);
    expect(againDeclineForCounterpart("nem szeretném újra látni Máriát", ["Mária"])).toBe(true);
    expect(againDeclineForCounterpart("nem szeretnék újra találkozni Gáborral", ["Gábor"])).toBe(true);
    expect(againDeclineForCounterpart("nem szeretnék újra találkozni Renée-vel", ["Renée"])).toBe(true);
    expect(againDeclineForCounterpart("szeretnék újra találkozni Máriával", ["Mária"])).toBe(false);
    expect(againDeclineForCounterpart("nem szeretnék még egyszer találkozni Máriával", ["Mária"])).toBe(true);
    expect(againDeclineForCounterpart("nem szeretnék még egyszer találkozni Máriával", ["Péter"])).toBe(false);
    expect(againDeclineForCounterpart("nem szeretném még egyszer látni Máriát", ["Mária"])).toBe(true);
    expect(againDeclineForCounterpart("szeretnék még egyszer találkozni Máriával", ["Mária"])).toBe(false);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["köszönöm újra", "neutral", false],
      ["köszönöm", "neutral", false],
      ["köszönöm szépen", "neutral", false],
      ["újra köszönöm", "neutral", false],
      ["nem vagyok biztos benne, hogy szeretnék újra találkozni", "neutral", false],
      ["nem tudom, hogy szeretnék újra találkozni", "neutral", false],
      ["nem tudom, hogy szeretnék még egyszer találkozni", "neutral", false],
      ["nem vagyok biztos benne, hogy szeretnék még egyszer találkozni", "neutral", false],
      ["köszönöm még egyszer", "neutral", false],
      ["még egyszer köszönöm", "neutral", false],
      ["szeretném még egyszer látni a filmet", "neutral", false],
      ["nem volt unalmas", "neutral", false],
      ["a beszélgetés nem volt unalmas", "neutral", false],
      ["ő nem volt udvariatlan", "neutral", false],
      ["nem éreztem magam kellemetlenül", "neutral", false],
      ["nem volt kínos", "neutral", false],
      ["a film nagyon unalmas volt", "neutral", false],
      ["az étel nagyszerű volt", "neutral", false],
      ["az idő nagyszerű volt", "neutral", false],
      ["a pincér nagyon udvariatlan volt", "neutral", false],
      ["szeretném újra látni a filmet", "neutral", false],
      ["fáradt vagyok", "neutral", false],
      ["még egy kávét kérek", "neutral", false],
      ["holnap érkezik", "neutral", false],
      ["nem tudom", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
      ["thanks again", "neutral", false],
      ["a vacsora nagyszerű volt", "neutral", false],
      ["a találkozás holnap hétkor van", "neutral", false],
      ["a film nagyon érdekes volt", "neutral", false],
      ["a szék kellemetlen volt", "neutral", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
