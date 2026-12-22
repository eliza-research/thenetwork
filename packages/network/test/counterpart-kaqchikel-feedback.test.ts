import { describe, expect, test } from "vitest";
import { againDeclineForCounterpart, feedbackOf } from "../src/classify.ts";

describe("Kaqchikel counterpart feedback", () => {
  test("positive cues read as positive", () => {
    const positive = [
      "janila utz",
      "utz",
      "kikot qak'u'x",
      "utz yitzijon rik'in ri winaq",
      "janila utz yitzijon rik'in ri winaq",
      "kikot nuk'u'x",
      "janila kikot nuk'u'x",
      "janila utz ri winaq",
      "utz winaq",
      "ninwajo' ri winaq",
      "janila ninwajo' ri winaq",
      "janila utz, kikot nuk'u'x",
      "kikot qak'u'x, utz yitzijon rik'in ri winaq",
      "ninwajo' ri winaq, kikot nuk'u'x",
      "janila utz ri winaq, kikot qak'u'x",
      "utz, janila utz",
      "janila utz, janila kikot nuk'u'x",
      "utz yitzijon rik'in ri winaq, ninwajo' ri winaq",
      "janila utz ri winaq, kikot nuk'u'x",
      "kikot nuk'u'x, utz",
      "janila kikot nuk'u'x, janila utz ri winaq",
    ];
    for (const sample of positive) {
      expect(feedbackOf(sample).sentiment, sample).toBe("positive");
    }
  });

  test("negative cues read as negative", () => {
    const negative = [
      "man k'o ta junam",
      "xa jub'a' junam",
      "man utz ta yitzijon rik'in ri winaq",
      "man utz ta",
      "man ninwajo' ta ri winaq",
      "man ninwajo' ta",
      "ri winaq itzel",
      "ri winaq janila itzel",
      "b'is nuk'u'x",
      "janila b'is nuk'u'x",
      "b'is",
      "janila kosib'al",
      "xa jub'a' utz",
      "kosib'al",
      "man kikot ta qak'u'x",
      "man kikot ta nuk'u'x",
      "man utz ta, b'is nuk'u'x",
      "man k'o ta junam, man utz ta yitzijon rik'in ri winaq",
      "janila kosib'al, b'is nuk'u'x",
      "ri winaq janila itzel, man ninwajo' ta",
      "xa jub'a' utz, xa jub'a' junam",
      "b'is nuk'u'x, man k'o ta junam",
      "man kikot ta nuk'u'x, man ninwajo' ta ri winaq",
      "b'is, man utz ta yitzijon rik'in ri winaq",
      "ri winaq itzel, man ninwajo' ta",
      "b'is nuk'u'x, man ninwajo' ta ri winaq",
      "xa jub'a' utz, man utz ta yitzijon rik'in ri winaq",
      "kosib'al, man ninwajo' ta",
      "janila b'is nuk'u'x, man ninwajo' ta ri winaq",
      "janila kosib'al, man k'o ta junam",
    ];
    for (const sample of negative) {
      expect(feedbackOf(sample).sentiment, sample).toBe("negative");
    }
  });

  test("meet-again cues read as again", () => {
    const again = [
      "ninwajo' nintz'et jun b'ey chik",
      "ninwajo' nintz'et",
      "ninwajo' nintz'et ana jun b'ey chik",
      "ninwajo' nintz'et ana marie jun b'ey chik",
      "ninwajo' yitzijon rik'in ana jun b'ey chik",
      "ninwajo' yitzijon rik'in ana marie jun b'ey chik",
      "ninwajo' yitzijon rik'in jun b'ey chik",
      "ninwajo' nintz'et alpha-beta jun b'ey chik",
      "janila utz, ninwajo' nintz'et",
      "ninwajo' nintz'et marko jun b'ey chik",
      "ninwajo' yitzijon rik'in marko jun b'ey chik",
      "man wetaman ta, pir ninwajo' nintz'et jun b'ey chik",
      "matyox, ninwajo' nintz'et jun b'ey chik",
      "ninwajo' nintz'et ana chwa'q jun b'ey chik",
      "jun b'ey chik ninwajo'",
      "janila utz, ninwajo' nintz'et jun b'ey chik",
      "kikot qak'u'x, ninwajo' nintz'et",
      "ninwajo' nintz'et josé jun b'ey chik",
    ];
    for (const sample of again) {
      expect(feedbackOf(sample).again, sample).toBe(true);
    }
  });

  test("negated meet-again declines read as no again", () => {
    const decline = [
      "man ninwajo' ta nintz'et jun b'ey chik",
      "man ninwajo' ta nintz'et",
      "man ninwajo' ta yitzijon rik'in jun b'ey chik",
      "man k'o ta jun b'ey chik",
      "jun b'ey chik man ninwajo' ta",
      "man  ninwajo' ta nintz'et jun b'ey chik",
      "janila utz, pir man ninwajo' ta nintz'et jun b'ey chik",
      "man ninwajo' ta nintz'et chwa'q jun b'ey chik",
      "man  ninwajo' ta yitzijon rik'in jun b'ey chik",
      "janila utz, pir man ninwajo' ta nintz'et",
      "man k'o ta junam, man ninwajo' ta nintz'et",
      "man ninwajo' ta nintz'et jun b'ey chik chwa'q",
    ];
    for (const sample of decline) {
      expect(feedbackOf(sample).again, sample).toBe(false);
      expect(againDeclineForCounterpart(sample, []), sample).toBe(true);
    }
  });

  test("a named decline declines only that counterpart", () => {
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et ana jun b'ey chik", ["Ana"]), "man ninwajo' ta nintz'et ana jun b'ey chik").toBe(true);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et ana jun b'ey chik", ["Marko"]), "man ninwajo' ta nintz'et ana jun b'ey chik").toBe(false);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et marko jun b'ey chik", ["Marko"]), "man ninwajo' ta nintz'et marko jun b'ey chik").toBe(true);
    expect(againDeclineForCounterpart("man ninwajo' ta yitzijon rik'in ana jun b'ey chik", ["Ana"]), "man ninwajo' ta yitzijon rik'in ana jun b'ey chik").toBe(true);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et ana marie jun b'ey chik", ["Ana Marie"]), "man ninwajo' ta nintz'et ana marie jun b'ey chik").toBe(true);
    expect(againDeclineForCounterpart("man ninwajo' ta yitzijon rik'in ana marie jun b'ey chik", ["Ana Marie"]), "man ninwajo' ta yitzijon rik'in ana marie jun b'ey chik").toBe(true);
    expect(againDeclineForCounterpart("man ninwajo' ta yitzijon rik'in ana marie jun b'ey chik", ["Ana"]), "man ninwajo' ta yitzijon rik'in ana marie jun b'ey chik").toBe(false);
    expect(againDeclineForCounterpart("man ninwajo' ta yitzijon rik'in marko jun b'ey chik", ["Marko"]), "man ninwajo' ta yitzijon rik'in marko jun b'ey chik").toBe(true);
    expect(againDeclineForCounterpart("man ninwajo' ta yitzijon rik'in ana jun b'ey chik", ["Marko"]), "man ninwajo' ta yitzijon rik'in ana jun b'ey chik").toBe(false);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et josé jun b'ey chik", ["José"]), "man ninwajo' ta nintz'et josé jun b'ey chik").toBe(true);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et josé jun b'ey chik", ["Jos"]), "man ninwajo' ta nintz'et josé jun b'ey chik").toBe(false);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et josé jun b'ey chik", ["José"]), "man ninwajo' ta nintz'et josé jun b'ey chik").toBe(true);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et robin jun b'ey chik", ["Robin"]), "man ninwajo' ta nintz'et robin jun b'ey chik").toBe(true);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et robin jun b'ey chik", ["Rob"]), "man ninwajo' ta nintz'et robin jun b'ey chik").toBe(false);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et jon jun b'ey chik", ["Jo"]), "man ninwajo' ta nintz'et jon jun b'ey chik").toBe(false);
    expect(againDeclineForCounterpart("ninwajo' nintz'et ana jun b'ey chik", ["Ana"]), "ninwajo' nintz'et ana jun b'ey chik").toBe(false);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et wachib'al jun b'ey chik", ["Ana"]), "man ninwajo' ta nintz'et wachib'al jun b'ey chik").toBe(false);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et ach'alal jun b'ey chik", ["Ana"]), "man ninwajo' ta nintz'et ach'alal jun b'ey chik").toBe(false);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et jun b'ey chik", ["Ana"]), "man ninwajo' ta nintz'et jun b'ey chik").toBe(true);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et marko jun b'ey chik", ["Ana"]), "man ninwajo' ta nintz'et marko jun b'ey chik").toBe(false);
    expect(againDeclineForCounterpart("man wetaman ta, ninwajo' nintz'et ana jun b'ey chik", ["Ana"]), "man wetaman ta, ninwajo' nintz'et ana jun b'ey chik").toBe(false);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et alpha-beta jun b'ey chik", ["Alpha-Beta"]), "man ninwajo' ta nintz'et alpha-beta jun b'ey chik").toBe(true);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et alpha-beta jun b'ey chik", ["Beta"]), "man ninwajo' ta nintz'et alpha-beta jun b'ey chik").toBe(false);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et alpha-beta jun b'ey chik", ["Alpha"]), "man ninwajo' ta nintz'et alpha-beta jun b'ey chik").toBe(false);
    expect(againDeclineForCounterpart("man ninwajo' ta yitzijon rik'in alpha-beta jun b'ey chik", ["Alpha-Beta"]), "man ninwajo' ta yitzijon rik'in alpha-beta jun b'ey chik").toBe(true);
    expect(againDeclineForCounterpart("man ninwajo' ta yitzijon rik'in alpha-beta jun b'ey chik", ["Beta"]), "man ninwajo' ta yitzijon rik'in alpha-beta jun b'ey chik").toBe(false);
    expect(againDeclineForCounterpart("man  ninwajo' ta nintz'et ana jun b'ey chik", ["Ana"]), "man  ninwajo' ta nintz'et ana jun b'ey chik").toBe(true);
    expect(againDeclineForCounterpart("man ninwajo' ta yitzijon rik'in ach'alal jun b'ey chik", ["Ana"]), "man ninwajo' ta yitzijon rik'in ach'alal jun b'ey chik").toBe(false);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et ana jun b'ey chik", ["Ana", "Marko"]), "man ninwajo' ta nintz'et ana jun b'ey chik").toBe(true);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et ana marie jun b'ey chik", ["Ana"]), "man ninwajo' ta nintz'et ana marie jun b'ey chik").toBe(false);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et chaq' jun b'ey chik", ["Marko"]), "man ninwajo' ta nintz'et chaq' jun b'ey chik").toBe(false);
    expect(againDeclineForCounterpart("man ninwajo' ta nintz'et ana chwa'q jun b'ey chik", ["Ana"]), "man ninwajo' ta nintz'et ana chwa'q jun b'ey chik").toBe(true);
  });

  test("benign controls stay unread", () => {
    const benign: [string, "positive" | "neutral" | "negative", boolean][] = [
      ["matyox", "neutral", false],
      ["matyox jun b'ey chik", "neutral", false],
      ["matyox, janila utz", "positive", false],
      ["man wetaman ta, ninwajo' nintz'et jun b'ey chik", "neutral", false],
      ["man janila wetaman ta ninwajo' nintz'et", "neutral", false],
      ["man wetaman ta, ninwajo' nintz'et ana jun b'ey chik", "neutral", false],
      ["ninwajo' nintz'et jun b'ey chik, pir man wetaman ta", "neutral", false],
      ["man wetaman ta, pir ninwajo' nintz'et jun b'ey chik", "neutral", true],
      ["man wetaman ta, pir ninwajo' nintz'et ana jun b'ey chik", "neutral", true],
      ["wachib'al utz", "neutral", false],
      ["wachib'al itzel", "neutral", false],
      ["wachib'al janila utz", "neutral", false],
      ["kape utz", "neutral", false],
      ["kape itzel", "neutral", false],
      ["way janila utz", "neutral", false],
      ["way itzel", "neutral", false],
      ["q'ojom utz", "neutral", false],
      ["jab' itzel", "neutral", false],
      ["jay utz", "neutral", false],
      ["winaq pa jay utz", "neutral", false],
      ["winaq pa jay itzel", "neutral", false],
      ["q'ojom itzel", "neutral", false],
      ["ninwajo' kape", "neutral", false],
      ["ninwajo' wachib'al", "neutral", false],
      ["ninwajo' q'ojom", "neutral", false],
      ["man ninwajo' ta kape", "neutral", false],
      ["man ninwajo' ta q'ojom", "neutral", false],
      ["man ninwajo' ta way", "neutral", false],
      ["ninwajo' nintz'et wachib'al jun b'ey chik", "neutral", false],
      ["ninwajo' yitzijon rik'in q'ojom jun b'ey chik", "neutral", false],
      ["ninwajo' nintz'et ach'alal jun b'ey chik", "neutral", false],
      ["ninwajo' nintz'et chaq' jun b'ey chik", "neutral", false],
      ["man ninwajo' ta nintz'et ach'alal jun b'ey chik", "neutral", false],
      ["man ninwajo' ta yitzijon rik'in ach'alal jun b'ey chik", "neutral", false],
      ["man b'is ta nuk'u'x", "neutral", false],
      ["ri winaq man itzel ta", "neutral", false],
      ["chwa'q samaj", "neutral", false],
      ["chwa'q yinb'e pa jay", "neutral", false],
      ["it was great", "positive", false],
      ["nothing in common", "negative", false],
    ];
    for (const [sample, sentiment, again] of benign) {
      expect(feedbackOf(sample).sentiment, sample).toBe(sentiment);
      expect(feedbackOf(sample).again, sample).toBe(again);
    }
  });
});
