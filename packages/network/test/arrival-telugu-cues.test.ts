import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Telugu arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Telugu folds to its Latin
// consonant skeleton inside the reader (Telugu consonants
// and vowel signs to Latin, virama dropped, Telugu digits
// to ASCII), since \b is ASCII-only. Denials, questions,
// another person's arrival, past/future days and conditions
// stay no update; almost-arrived reads en route, never arrived.
test.each([
  ["ఈ ప్రదేశం మూసివేయబడింది", "venue_closed", undefined],
  ["కేఫ్ మూసివేయబడింది", "venue_closed", undefined],
  ["రెస్టారెంట్ మూసివేయబడింది", "venue_closed", undefined],
  ["బార్ మూసివేయబడింది", "venue_closed", undefined],
  ["ఈరోజు మూసివేయబడింది", "venue_closed", undefined],
  ["ఇంకా తెరవలేదు", "venue_closed", undefined],
  ["తలుపుకు తాళం ఉంది", "venue_closed", undefined],
  ["బోర్డులో మూసివేయబడింది అని ఉంది", "venue_closed", undefined],
  ["మూసివేయబడింది", "venue_closed", undefined],
  ["ఇక్కడ నిండిపోయింది", "venue_full", undefined],
  ["ఈ ప్రదేశం నిండిపోయింది", "venue_full", undefined],
  ["ఏ టేబుల్ ఖాళీగా లేదు", "venue_full", undefined],
  ["అన్ని టేబుళ్లు నిండిపోయాయి", "venue_full", undefined],
  ["పొడవైన వరుస ఉంది", "venue_full", undefined],
  ["ఒక గంట వేచి ఉండాలి", "venue_full", undefined],
  ["నిన్ను కనుగొన్నాను", "met", undefined],
  ["నేను నీతో ఉన్నాను", "met", undefined],
  ["మనం కలిసి ఉన్నాం", "met", undefined],
  ["మనం అందరం కలిసి ఉన్నాం", "met", undefined],
  ["మనం కలిసి కూర్చున్నాం", "met", undefined],
  ["అందరూ ఇక్కడ ఉన్నారు", "met", undefined],
  ["అందరూ వచ్చేశారు", "met", undefined],
  ["మనం అందరం ఇక్కడ ఉన్నాం", "met", undefined],
  ["నువ్వు కనిపించడం లేదు", "cannot_find", undefined],
  ["నిన్ను చూడలేకపోతున్నాను", "cannot_find", undefined],
  ["ఎవరూ కనిపించడం లేదు", "cannot_find", undefined],
  ["ప్రవేశద్వారం కనుగొనలేకపోతున్నాను", "cannot_find", undefined],
  ["నిన్ను వెతుకుతున్నాను", "cannot_find", undefined],
  ["నువ్వు ఎక్కడ ఉన్నావు ?", "cannot_find", undefined],
  ["మీరు ఎక్కడ ఉన్నారు ?", "cannot_find", undefined],
  ["టేబుల్ దొరికింది", "seated", undefined],
  ["మాకు టేబుల్ ఉంది", "seated", undefined],
  ["నేను కూర్చున్నాను", "seated", undefined],
  ["మనం బయట కూర్చున్నాం", "seated", undefined],
  ["మనం కూర్చున్నాం", "seated", undefined],
  ["నేను వచ్చేశాను", "arrived", undefined],
  ["మనం వచ్చేశాం", "arrived", undefined],
  ["నేను ఇక్కడ ఉన్నాను", "arrived", undefined],
  ["మనం ఇక్కడ ఉన్నాం", "arrived", undefined],
  ["నీ కోసం వేచి ఉన్నాను", "arrived", undefined],
  ["ప్రవేశద్వారం ముందు ఉన్నాను", "arrived", undefined],
  ["నేను లోపల ఉన్నాను", "arrived", undefined],
  ["నేను బయట ఉన్నాను", "arrived", undefined],
  ["నేను దారిలో ఉన్నాను", "en_route", undefined],
  ["మనం దారిలో ఉన్నాం", "en_route", undefined],
  ["దాదాపు వచ్చేశాను", "en_route", undefined],
  ["దాదాపు అక్కడ ఉన్నాను", "en_route", undefined],
  ["దాదాపు ఇక్కడ ఉన్నాను", "en_route", undefined],
  ["ఇప్పుడే బయలుదేరాను", "en_route", undefined],
  ["నేను టాక్సీలో ఉన్నాను", "en_route", undefined],
  ["టాక్సీ తీసుకున్నాను", "en_route", undefined],
  ["త్వరలో వస్తాను", "en_route", undefined],
  ["వస్తున్నాను", "en_route", undefined],
  ["నేను దారిలో ఉన్నాను, పది నిమిషాల్లో", "en_route", 10],
  ["ఐదు నిమిషాల్లో", "en_route", 5],
  ["ఇరవై ఐదు నిమిషాల్లో", "en_route", 25],
  ["పదిహేను నిమిషాల్లో", "en_route", 15],
  ["ముప్పై నిమిషాల్లో", "en_route", 30],
  ["అర గంటలో", "en_route", 30],
  ["ఒక గంటలో", "en_route", 60],
  ["ఒక నిమిషంలో", "en_route", 1],
  ["రెండు నిమిషాల్లో", "en_route", 2],
  ["౫ నిమిషాల్లో", "en_route", 5],
  ["౧౦ నిమిషాల్లో", "en_route", 10],
  ["నేను ఇక్కడ ఉన్నాను, పది నిమిషాల్లో", "en_route", 10],
  ["పది నిమిషాల్లో, నేను ఇక్కడ ఉన్నాను", "en_route", 10],
  ["నేను వచ్చేశాను, నీ కోసం వేచి ఉన్నాను", "arrived", undefined],
  ["మనం అందరం కలిసి ఉన్నాం", "met", undefined],
  ["పది నిమిషాల్లో వచ్చేస్తాను", "en_route", 10],
  ["ఇరవై నిమిషాల్లో", "en_route", 20],
  ["నలభై ఐదు నిమిషాల్లో", "en_route", 45],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["నేను ఇక్కడ లేను", undefined, undefined],
  ["ఈ ప్రదేశం మూసివేయబడింది కాదు", undefined, undefined],
  ["ఈ ప్రదేశం మూసివేయబడింది ?", undefined, undefined],
  ["ఇక్కడ నిండిపోయింది ?", undefined, undefined],
  ["అతను అంటున్నాడు నేను ఇక్కడ ఉన్నాను", undefined, undefined],
  ["ఒకవేళ నేను వచ్చేశాను", undefined, undefined],
  ["ఒకవేళ త్వరలో వస్తాను పది నిమిషాల్లో", undefined, undefined],
  ["నేను రేపు ఇక్కడ ఉన్నాను", undefined, undefined],
  ["రేపు, నేను ఇక్కడ ఉన్నాను", undefined, undefined],
  ["నిన్న, ఇక్కడ నిండిపోయింది", undefined, undefined],
  ["నేను ఇంట్లో ఉన్నాను", undefined, undefined],
  ["తెరిచి ఉంది", undefined, undefined],
  ["టేబుల్ ఖాళీగా ఉంది", undefined, undefined],
  ["మనం ఎప్పుడు కలుద్దాం ?", undefined, undefined],
  ["అతను వచ్చేశాడు", undefined, undefined],
  ["వారు వచ్చేశారు", undefined, undefined],
  ["వచ్చే వారం, నేను ఇక్కడ ఉన్నాను", undefined, undefined]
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

test.each(["అందరూ ఇక్కడ ఉన్నారు", "అందరూ వచ్చేశారు", "మనం అందరం ఇక్కడ ఉన్నాం"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
