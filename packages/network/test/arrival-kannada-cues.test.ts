import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Kannada arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Kannada folds to its Latin
// consonant skeleton inside the reader (Kannada consonants
// and vowel signs to Latin, virama dropped, Kannada digits
// to ASCII), since \b is ASCII-only. Denials, questions,
// another person's arrival, past/future days and conditions
// stay no update; almost-arrived reads en route, never arrived.
test.each([
  ["ಈ ಸ್ಥಳ ಮುಚ್ಚಿದೆ", "venue_closed", undefined],
  ["ಕೆಫೆ ಮುಚ್ಚಿದೆ", "venue_closed", undefined],
  ["ರೆಸ್ಟೋರೆಂಟ್ ಮುಚ್ಚಿದೆ", "venue_closed", undefined],
  ["ಬಾರ್ ಮುಚ್ಚಿದೆ", "venue_closed", undefined],
  ["ಇಂದು ಮುಚ್ಚಿದೆ", "venue_closed", undefined],
  ["ಇನ್ನೂ ತೆರೆದಿಲ್ಲ", "venue_closed", undefined],
  ["ಬಾಗಿಲಿಗೆ ಬೀಗ ಇದೆ", "venue_closed", undefined],
  ["ಬೋರ್ಡಿನಲ್ಲಿ ಮುಚ್ಚಿದೆ ಎಂದು ಇದೆ", "venue_closed", undefined],
  ["ಮುಚ್ಚಿದೆ", "venue_closed", undefined],
  ["ಇಲ್ಲಿ ತುಂಬಿದೆ", "venue_full", undefined],
  ["ಈ ಸ್ಥಳ ತುಂಬಿದೆ", "venue_full", undefined],
  ["ಯಾವ ಮೇಜು ಖಾಲಿ ಇಲ್ಲ", "venue_full", undefined],
  ["ಎಲ್ಲಾ ಮೇಜುಗಳು ತುಂಬಿವೆ", "venue_full", undefined],
  ["ಉದ್ದದ ಸಾಲು ಇದೆ", "venue_full", undefined],
  ["ಒಂದು ಗಂಟೆ ಕಾಯಬೇಕು", "venue_full", undefined],
  ["ನಿನ್ನನ್ನು ಕಂಡುಕೊಂಡಿದ್ದೇನೆ", "met", undefined],
  ["ನಾನು ನಿನ್ನ ಜೊತೆ ಇದ್ದೇನೆ", "met", undefined],
  ["ನಾವು ಒಟ್ಟಿಗೆ ಇದ್ದೇವೆ", "met", undefined],
  ["ನಾವು ಎಲ್ಲರೂ ಒಟ್ಟಿಗೆ ಇದ್ದೇವೆ", "met", undefined],
  ["ನಾವು ಒಟ್ಟಿಗೆ ಕುಳಿತಿದ್ದೇವೆ", "met", undefined],
  ["ಎಲ್ಲರೂ ಇಲ್ಲಿ ಇದ್ದಾರೆ", "met", undefined],
  ["ಎಲ್ಲರೂ ಬಂದಿದ್ದಾರೆ", "met", undefined],
  ["ನಾವು ಎಲ್ಲರೂ ಇಲ್ಲಿ ಇದ್ದೇವೆ", "met", undefined],
  ["ನೀನು ಕಾಣಿಸುತ್ತಿಲ್ಲ", "cannot_find", undefined],
  ["ನಿನ್ನನ್ನು ನೋಡಲು ಸಾಧ್ಯವಾಗುತ್ತಿಲ್ಲ", "cannot_find", undefined],
  ["ಯಾರೂ ಕಾಣಿಸುತ್ತಿಲ್ಲ", "cannot_find", undefined],
  ["ಪ್ರವೇಶದ್ವಾರ ಕಂಡುಹಿಡಿಯಲು ಸಾಧ್ಯವಾಗುತ್ತಿಲ್ಲ", "cannot_find", undefined],
  ["ನಿನ್ನನ್ನು ಹುಡುಕುತ್ತಿದ್ದೇನೆ", "cannot_find", undefined],
  ["ನೀನು ಎಲ್ಲಿ ಇದ್ದೀಯ ?", "cannot_find", undefined],
  ["ನೀವು ಎಲ್ಲಿ ಇದ್ದೀರಿ ?", "cannot_find", undefined],
  ["ಮೇಜು ಸಿಕ್ಕಿದೆ", "seated", undefined],
  ["ನಮಗೆ ಮೇಜು ಇದೆ", "seated", undefined],
  ["ನಾನು ಕುಳಿತಿದ್ದೇನೆ", "seated", undefined],
  ["ನಾವು ಹೊರಗೆ ಕುಳಿತಿದ್ದೇವೆ", "seated", undefined],
  ["ನಾವು ಕುಳಿತಿದ್ದೇವೆ", "seated", undefined],
  ["ನಾನು ಬಂದಿದ್ದೇನೆ", "arrived", undefined],
  ["ನಾವು ಬಂದಿದ್ದೇವೆ", "arrived", undefined],
  ["ನಾನು ಇಲ್ಲಿ ಇದ್ದೇನೆ", "arrived", undefined],
  ["ನಾವು ಇಲ್ಲಿ ಇದ್ದೇವೆ", "arrived", undefined],
  ["ನಿನಗಾಗಿ ಕಾಯುತ್ತಿದ್ದೇನೆ", "arrived", undefined],
  ["ಪ್ರವೇಶದ್ವಾರದ ಮುಂದೆ ಇದ್ದೇನೆ", "arrived", undefined],
  ["ನಾನು ಒಳಗೆ ಇದ್ದೇನೆ", "arrived", undefined],
  ["ನಾನು ಹೊರಗೆ ಇದ್ದೇನೆ", "arrived", undefined],
  ["ನಾನು ದಾರಿಯಲ್ಲಿ ಇದ್ದೇನೆ", "en_route", undefined],
  ["ನಾವು ದಾರಿಯಲ್ಲಿ ಇದ್ದೇವೆ", "en_route", undefined],
  ["ಬಹುತೇಕ ಬಂದಿದ್ದೇನೆ", "en_route", undefined],
  ["ಬಹುತೇಕ ಅಲ್ಲಿ ಇದ್ದೇನೆ", "en_route", undefined],
  ["ಬಹುತೇಕ ಇಲ್ಲಿ ಇದ್ದೇನೆ", "en_route", undefined],
  ["ಈಗಷ್ಟೇ ಹೊರಟಿದ್ದೇನೆ", "en_route", undefined],
  ["ನಾನು ಟ್ಯಾಕ್ಸಿಯಲ್ಲಿ ಇದ್ದೇನೆ", "en_route", undefined],
  ["ಟ್ಯಾಕ್ಸಿ ತೆಗೆದುಕೊಂಡಿದ್ದೇನೆ", "en_route", undefined],
  ["ಶೀಘ್ರದಲ್ಲಿ ಬರುತ್ತೇನೆ", "en_route", undefined],
  ["ಬರುತ್ತಿದ್ದೇನೆ", "en_route", undefined],
  ["ನಾನು ದಾರಿಯಲ್ಲಿ ಇದ್ದೇನೆ, ಹತ್ತು ನಿಮಿಷಗಳಲ್ಲಿ", "en_route", 10],
  ["ಐದು ನಿಮಿಷಗಳಲ್ಲಿ", "en_route", 5],
  ["ಇಪ್ಪತ್ತೈದು ನಿಮಿಷಗಳಲ್ಲಿ", "en_route", 25],
  ["ಹದಿನೈದು ನಿಮಿಷಗಳಲ್ಲಿ", "en_route", 15],
  ["ಮೂವತ್ತು ನಿಮಿಷಗಳಲ್ಲಿ", "en_route", 30],
  ["ಅರ್ಧ ಗಂಟೆಯಲ್ಲಿ", "en_route", 30],
  ["ಒಂದು ಗಂಟೆಯಲ್ಲಿ", "en_route", 60],
  ["ಒಂದು ನಿಮಿಷದಲ್ಲಿ", "en_route", 1],
  ["ಎರಡು ನಿಮಿಷಗಳಲ್ಲಿ", "en_route", 2],
  ["೫ ನಿಮಿಷಗಳಲ್ಲಿ", "en_route", 5],
  ["೧೦ ನಿಮಿಷಗಳಲ್ಲಿ", "en_route", 10],
  ["ನಾನು ಇಲ್ಲಿ ಇದ್ದೇನೆ, ಹತ್ತು ನಿಮಿಷಗಳಲ್ಲಿ", "en_route", 10],
  ["ಹತ್ತು ನಿಮಿಷಗಳಲ್ಲಿ, ನಾನು ಇಲ್ಲಿ ಇದ್ದೇನೆ", "en_route", 10],
  ["ನಾನು ಬಂದಿದ್ದೇನೆ, ನಿನಗಾಗಿ ಕಾಯುತ್ತಿದ್ದೇನೆ", "arrived", undefined],
  ["ನಾವು ಎಲ್ಲರೂ ಒಟ್ಟಿಗೆ ಇದ್ದೇವೆ", "met", undefined],
  ["ಹತ್ತು ನಿಮಿಷಗಳಲ್ಲಿ ಬರುತ್ತೇನೆ", "en_route", 10],
  ["ಇಪ್ಪತ್ತು ನಿಮಿಷಗಳಲ್ಲಿ", "en_route", 20],
  ["ನಲವತ್ತೈದು ನಿಮಿಷಗಳಲ್ಲಿ", "en_route", 45],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["ನಾನು ಇಲ್ಲಿ ಇಲ್ಲ", undefined, undefined],
  ["ಈ ಸ್ಥಳ ಮುಚ್ಚಿಲ್ಲ", undefined, undefined],
  ["ಈ ಸ್ಥಳ ಮುಚ್ಚಿದೆ ?", undefined, undefined],
  ["ಇಲ್ಲಿ ತುಂಬಿದೆ ?", undefined, undefined],
  ["ಅವನು ಹೇಳುತ್ತಾನೆ ನಾನು ಇಲ್ಲಿ ಇದ್ದೇನೆ", undefined, undefined],
  ["ಬಹುಶಃ ನಾನು ಬಂದಿದ್ದೇನೆ", undefined, undefined],
  ["ಬಹುಶಃ ಶೀಘ್ರದಲ್ಲಿ ಬರುತ್ತೇನೆ ಹತ್ತು ನಿಮಿಷಗಳಲ್ಲಿ", undefined, undefined],
  ["ನಾನು ನಾಳೆ ಇಲ್ಲಿ ಇದ್ದೇನೆ", undefined, undefined],
  ["ನಾಳೆ, ನಾನು ಇಲ್ಲಿ ಇದ್ದೇನೆ", undefined, undefined],
  ["ನಿನ್ನೆ, ಇಲ್ಲಿ ತುಂಬಿದೆ", undefined, undefined],
  ["ನಾನು ಮನೆಯಲ್ಲಿ ಇದ್ದೇನೆ", undefined, undefined],
  ["ತೆರೆದಿದೆ", undefined, undefined],
  ["ಮೇಜು ಖಾಲಿ ಇದೆ", undefined, undefined],
  ["ನಾವು ಯಾವಾಗ ಸಿಗುತ್ತೇವೆ ?", undefined, undefined],
  ["ಅವನು ಬಂದಿದ್ದಾನೆ", undefined, undefined],
  ["ಅವರು ಬಂದಿದ್ದಾರೆ", undefined, undefined],
  ["ಮುಂದಿನ ವಾರ, ನಾನು ಇಲ್ಲಿ ಇದ್ದೇನೆ", undefined, undefined]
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

test.each(["ಎಲ್ಲರೂ ಇಲ್ಲಿ ಇದ್ದಾರೆ", "ಎಲ್ಲರೂ ಬಂದಿದ್ದಾರೆ", "ನಾವು ಎಲ್ಲರೂ ಇಲ್ಲಿ ಇದ್ದೇವೆ"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
