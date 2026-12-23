import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Marathi arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Marathi folds to its Latin
// consonant skeleton inside the reader (Devanagari consonants
// and vowel signs to Latin, virama dropped, Devanagari digits
// to ASCII), since \b is ASCII-only. Full-phrase cues keep it
// distinct from Nepali and Hindi, which share the script. Denials, questions,
// another person's arrival, past/future days and conditions
// stay no update; almost-arrived reads en route, never arrived.
test.each([
  ["हे ठिकाण बंद आहे", "venue_closed", undefined],
  ["कॅफे बंद आहे", "venue_closed", undefined],
  ["रेस्टॉरंट बंद आहे", "venue_closed", undefined],
  ["बार बंद आहे", "venue_closed", undefined],
  ["आज बंद आहे", "venue_closed", undefined],
  ["अजून उघडले नाही", "venue_closed", undefined],
  ["दाराला कुलूप आहे", "venue_closed", undefined],
  ["फलकावर बंद आहे असे लिहिले आहे", "venue_closed", undefined],
  ["बंद आहे", "venue_closed", undefined],
  ["इथे भरले आहे", "venue_full", undefined],
  ["हे ठिकाण भरले आहे", "venue_full", undefined],
  ["एकही टेबल रिकामे नाही", "venue_full", undefined],
  ["सगळी टेबले भरली आहेत", "venue_full", undefined],
  ["लांब रांग आहे", "venue_full", undefined],
  ["एक तास थांबावे लागेल", "venue_full", undefined],
  ["मला तू सापडलास", "met", undefined],
  ["मी तुझ्यासोबत आहे", "met", undefined],
  ["आपण एकत्र आहोत", "met", undefined],
  ["आपण सगळे एकत्र आहोत", "met", undefined],
  ["आपण एकत्र बसलो आहोत", "met", undefined],
  ["सगळे इथे आहेत", "met", undefined],
  ["सगळे आले आहेत", "met", undefined],
  ["आपण सगळे इथे आहोत", "met", undefined],
  ["तू दिसत नाहीस", "cannot_find", undefined],
  ["मला तू दिसत नाही", "cannot_find", undefined],
  ["कोणीही दिसत नाही", "cannot_find", undefined],
  ["प्रवेशद्वार सापडत नाही", "cannot_find", undefined],
  ["मी तुला शोधत आहे", "cannot_find", undefined],
  ["तू कुठे आहेस ?", "cannot_find", undefined],
  ["तुम्ही कुठे आहात ?", "cannot_find", undefined],
  ["टेबल मिळाले", "seated", undefined],
  ["आमच्याकडे टेबल आहे", "seated", undefined],
  ["मी बसलो आहे", "seated", undefined],
  ["आपण बाहेर बसलो आहोत", "seated", undefined],
  ["आपण बसलो आहोत", "seated", undefined],
  ["मी आलो आहे", "arrived", undefined],
  ["आपण आलो आहोत", "arrived", undefined],
  ["मी इथे आहे", "arrived", undefined],
  ["आपण इथे आहोत", "arrived", undefined],
  ["मी तुझी वाट पाहत आहे", "arrived", undefined],
  ["मी प्रवेशद्वारासमोर आहे", "arrived", undefined],
  ["मी आत आहे", "arrived", undefined],
  ["मी बाहेर आहे", "arrived", undefined],
  ["मी वाटेत आहे", "en_route", undefined],
  ["आपण वाटेत आहोत", "en_route", undefined],
  ["जवळजवळ आलो आहे", "en_route", undefined],
  ["जवळजवळ तिथे आहे", "en_route", undefined],
  ["जवळजवळ इथे आहे", "en_route", undefined],
  ["मी नुकताच निघालो आहे", "en_route", undefined],
  ["मी टॅक्सीत आहे", "en_route", undefined],
  ["मी टॅक्सी घेतली आहे", "en_route", undefined],
  ["मी लवकरच येईन", "en_route", undefined],
  ["मी येत आहे", "en_route", undefined],
  ["मी वाटेत आहे, दहा मिनिटांत", "en_route", 10],
  ["पाच मिनिटांत", "en_route", 5],
  ["पंचवीस मिनिटांत", "en_route", 25],
  ["पंधरा मिनिटांत", "en_route", 15],
  ["तीस मिनिटांत", "en_route", 30],
  ["अर्ध्या तासात", "en_route", 30],
  ["एक तासात", "en_route", 60],
  ["एक मिनिटात", "en_route", 1],
  ["दोन मिनिटांत", "en_route", 2],
  ["५ मिनिटांत", "en_route", 5],
  ["१० मिनिटांत", "en_route", 10],
  ["मी इथे आहे, दहा मिनिटांत", "en_route", 10],
  ["दहा मिनिटांत, मी इथे आहे", "en_route", 10],
  ["मी आलो आहे, मी तुझी वाट पाहत आहे", "arrived", undefined],
  ["आपण सगळे एकत्र आहोत", "met", undefined],
  ["दहा मिनिटांत पोहोचेन", "en_route", 10],
  ["वीस मिनिटांत", "en_route", 20],
  ["पंचेचाळीस मिनिटांत", "en_route", 45],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["मी इथे नाही", undefined, undefined],
  ["हे ठिकाण बंद नाही", undefined, undefined],
  ["हे ठिकाण बंद आहे ?", undefined, undefined],
  ["इथे भरले आहे ?", undefined, undefined],
  ["तो म्हणतो मी इथे आहे", undefined, undefined],
  ["कदाचित मी आलो आहे", undefined, undefined],
  ["कदाचित मी लवकरच येईन दहा मिनिटांत", undefined, undefined],
  ["मी उद्या इथे आहे", undefined, undefined],
  ["उद्या, मी इथे आहे", undefined, undefined],
  ["काल, इथे भरले आहे", undefined, undefined],
  ["मी घरी आहे", undefined, undefined],
  ["उघडे आहे", undefined, undefined],
  ["टेबल रिकामे आहे", undefined, undefined],
  ["आपण कधी भेटणार ?", undefined, undefined],
  ["तो आला आहे", undefined, undefined],
  ["ते आले आहेत", undefined, undefined],
  ["पुढच्या आठवड्यात, मी इथे आहे", undefined, undefined]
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

test.each(["सगळे इथे आहेत", "सगळे आले आहेत", "आपण सगळे इथे आहोत"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
