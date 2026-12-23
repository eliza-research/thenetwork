import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Nepali arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Nepali folds to its Latin
// consonant skeleton inside the reader (Devanagari consonants
// and vowel signs to Latin, virama dropped, Devanagari digits
// to ASCII), since \b is ASCII-only. Full-phrase cues keep it
// distinct from Marathi and Hindi, which share the script. Denials, questions,
// another person's arrival, past/future days and conditions
// stay no update; almost-arrived reads en route, never arrived.
test.each([
  ["यो ठाउँ बन्द छ", "venue_closed", undefined],
  ["क्याफे बन्द छ", "venue_closed", undefined],
  ["रेस्टुरेन्ट बन्द छ", "venue_closed", undefined],
  ["बार बन्द छ", "venue_closed", undefined],
  ["आज बन्द छ", "venue_closed", undefined],
  ["अझै खुलेको छैन", "venue_closed", undefined],
  ["ढोकामा ताल्चा छ", "venue_closed", undefined],
  ["बोर्डमा बन्द छ भनेर लेखिएको छ", "venue_closed", undefined],
  ["बन्द छ", "venue_closed", undefined],
  ["यहाँ भरिएको छ", "venue_full", undefined],
  ["यो ठाउँ भरिएको छ", "venue_full", undefined],
  ["कुनै टेबल खाली छैन", "venue_full", undefined],
  ["सबै टेबल भरिएका छन्", "venue_full", undefined],
  ["लामो लाइन छ", "venue_full", undefined],
  ["एक घण्टा पर्खनुपर्छ", "venue_full", undefined],
  ["मैले तिमीलाई भेटेँ", "met", undefined],
  ["म तिमीसँग छु", "met", undefined],
  ["हामी सँगै छौं", "met", undefined],
  ["हामी सबै सँगै छौं", "met", undefined],
  ["हामी सँगै बसेका छौं", "met", undefined],
  ["सबै यहाँ छन्", "met", undefined],
  ["सबै आइपुगेका छन्", "met", undefined],
  ["हामी सबै यहाँ छौं", "met", undefined],
  ["तिमी देखिँदैनौ", "cannot_find", undefined],
  ["म तिमीलाई देख्न सक्दिनँ", "cannot_find", undefined],
  ["कोही देखिँदैन", "cannot_find", undefined],
  ["प्रवेशद्वार भेटिँदैन", "cannot_find", undefined],
  ["म तिमीलाई खोज्दै छु", "cannot_find", undefined],
  ["तिमी कहाँ छौ ?", "cannot_find", undefined],
  ["तपाईं कहाँ हुनुहुन्छ ?", "cannot_find", undefined],
  ["टेबल पाइयो", "seated", undefined],
  ["हामीसँग टेबल छ", "seated", undefined],
  ["म बसेको छु", "seated", undefined],
  ["हामी बाहिर बसेका छौं", "seated", undefined],
  ["हामी बसेका छौं", "seated", undefined],
  ["म आइपुगेको छु", "arrived", undefined],
  ["हामी आइपुगेका छौं", "arrived", undefined],
  ["म यहाँ छु", "arrived", undefined],
  ["हामी यहाँ छौं", "arrived", undefined],
  ["म तिम्रो प्रतीक्षा गर्दै छु", "arrived", undefined],
  ["म प्रवेशद्वार अगाडि छु", "arrived", undefined],
  ["म भित्र छु", "arrived", undefined],
  ["म बाहिर छु", "arrived", undefined],
  ["म बाटोमा छु", "en_route", undefined],
  ["हामी बाटोमा छौं", "en_route", undefined],
  ["झण्डै आइपुगेको छु", "en_route", undefined],
  ["झण्डै त्यहाँ छु", "en_route", undefined],
  ["झण्डै यहाँ छु", "en_route", undefined],
  ["म भर्खरै निस्किएको छु", "en_route", undefined],
  ["म ट्याक्सीमा छु", "en_route", undefined],
  ["मैले ट्याक्सी लिएको छु", "en_route", undefined],
  ["म चाँडै आउँछु", "en_route", undefined],
  ["म आउँदै छु", "en_route", undefined],
  ["म बाटोमा छु, दस मिनेटमा", "en_route", 10],
  ["पाँच मिनेटमा", "en_route", 5],
  ["पच्चीस मिनेटमा", "en_route", 25],
  ["पन्ध्र मिनेटमा", "en_route", 15],
  ["तीस मिनेटमा", "en_route", 30],
  ["आधा घण्टामा", "en_route", 30],
  ["एक घण्टामा", "en_route", 60],
  ["एक मिनेटमा", "en_route", 1],
  ["दुई मिनेटमा", "en_route", 2],
  ["५ मिनेटमा", "en_route", 5],
  ["१० मिनेटमा", "en_route", 10],
  ["म यहाँ छु, दस मिनेटमा", "en_route", 10],
  ["दस मिनेटमा, म यहाँ छु", "en_route", 10],
  ["म आइपुगेको छु, म तिम्रो प्रतीक्षा गर्दै छु", "arrived", undefined],
  ["हामी सबै सँगै छौं", "met", undefined],
  ["दस मिनेटमा पुग्छु", "en_route", 10],
  ["बीस मिनेटमा", "en_route", 20],
  ["पैँतालीस मिनेटमा", "en_route", 45],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["म यहाँ छैन", undefined, undefined],
  ["यो ठाउँ बन्द छैन", undefined, undefined],
  ["यो ठाउँ बन्द छ ?", undefined, undefined],
  ["यहाँ भरिएको छ ?", undefined, undefined],
  ["ऊ भन्छ म यहाँ छु", undefined, undefined],
  ["सायद म आइपुगेको छु", undefined, undefined],
  ["सायद म चाँडै आउँछु दस मिनेटमा", undefined, undefined],
  ["म भोलि यहाँ छु", undefined, undefined],
  ["भोलि, म यहाँ छु", undefined, undefined],
  ["हिजो, यहाँ भरिएको छ", undefined, undefined],
  ["म घरमा छु", undefined, undefined],
  ["खुलेको छ", undefined, undefined],
  ["टेबल खाली छ", undefined, undefined],
  ["हामी कहिले भेट्छौं ?", undefined, undefined],
  ["ऊ आइपुगेको छ", undefined, undefined],
  ["उनीहरू आइपुगेका छन्", undefined, undefined],
  ["आगामी हप्ता, म यहाँ छु", undefined, undefined]
] as const)("reads %j as %s", (body, state, etaMinutes) => {
  const got = parseArrivalText(body);
  if (state === undefined) {
    expect(got).toBeUndefined();
  } else if (etaMinutes === undefined) {
    expect(got?.state).toBe(state);
  } else {
    expect(got).toMatchObject({ state, etaMinutes });
  }
});

test.each(["सबै यहाँ छन्", "सबै आइपुगेका छन्", "हामी सबै यहाँ छौं"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
