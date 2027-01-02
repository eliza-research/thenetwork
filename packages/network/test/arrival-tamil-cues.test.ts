import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Tamil arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Tamil folds to its Latin
// consonant skeleton inside the reader (Tamil consonants
// and vowel signs to Latin, virama dropped, Tamil digits
// to ASCII), since \b is ASCII-only. Denials, questions,
// another person's arrival, past/future days and conditions
// stay no update; almost-arrived reads en route, never arrived.
test.each([
  ["இந்த இடம் மூடப்பட்டுள்ளது", "venue_closed", undefined],
  ["கஃபே மூடப்பட்டுள்ளது", "venue_closed", undefined],
  ["உணவகம் மூடப்பட்டுள்ளது", "venue_closed", undefined],
  ["பார் மூடப்பட்டுள்ளது", "venue_closed", undefined],
  ["இன்று மூடப்பட்டுள்ளது", "venue_closed", undefined],
  ["இன்னும் திறக்கவில்லை", "venue_closed", undefined],
  ["கதவில் பூட்டு உள்ளது", "venue_closed", undefined],
  ["பலகையில் மூடப்பட்டது என்று உள்ளது", "venue_closed", undefined],
  ["மூடப்பட்டுள்ளது", "venue_closed", undefined],
  ["இங்கே நிரம்பியுள்ளது", "venue_full", undefined],
  ["இந்த இடம் நிரம்பியுள்ளது", "venue_full", undefined],
  ["எந்த மேசையும் காலியாக இல்லை", "venue_full", undefined],
  ["எல்லா மேசைகளும் நிரம்பியுள்ளன", "venue_full", undefined],
  ["நீண்ட வரிசை உள்ளது", "venue_full", undefined],
  ["ஒரு மணி நேரம் காத்திருக்க வேண்டும்", "venue_full", undefined],
  ["உன்னைக் கண்டுபிடித்துவிட்டேன்", "met", undefined],
  ["நான் உன்னுடன் இருக்கிறேன்", "met", undefined],
  ["நாம் ஒன்றாக இருக்கிறோம்", "met", undefined],
  ["நாம் எல்லோரும் ஒன்றாக இருக்கிறோம்", "met", undefined],
  ["நாம் ஒன்றாக அமர்ந்திருக்கிறோம்", "met", undefined],
  ["எல்லோரும் இங்கே இருக்கிறார்கள்", "met", undefined],
  ["எல்லோரும் வந்துவிட்டார்கள்", "met", undefined],
  ["நாம் எல்லோரும் இங்கே இருக்கிறோம்", "met", undefined],
  ["உன்னைக் காணவில்லை", "cannot_find", undefined],
  ["உன்னைப் பார்க்க முடியவில்லை", "cannot_find", undefined],
  ["யாரையும் பார்க்க முடியவில்லை", "cannot_find", undefined],
  ["நுழைவாயிலைக் கண்டுபிடிக்க முடியவில்லை", "cannot_find", undefined],
  ["உன்னைத் தேடுகிறேன்", "cannot_find", undefined],
  ["நீ எங்கே இருக்கிறாய் ?", "cannot_find", undefined],
  ["நீங்கள் எங்கே இருக்கிறீர்கள் ?", "cannot_find", undefined],
  ["மேசை கிடைத்துவிட்டது", "seated", undefined],
  ["எங்களுக்கு மேசை உள்ளது", "seated", undefined],
  ["நான் அமர்ந்திருக்கிறேன்", "seated", undefined],
  ["நாம் வெளியே அமர்ந்திருக்கிறோம்", "seated", undefined],
  ["நாம் அமர்ந்திருக்கிறோம்", "seated", undefined],
  ["நான் வந்துவிட்டேன்", "arrived", undefined],
  ["நாம் வந்துவிட்டோம்", "arrived", undefined],
  ["நான் இங்கே இருக்கிறேன்", "arrived", undefined],
  ["நாம் இங்கே இருக்கிறோம்", "arrived", undefined],
  ["உனக்காகக் காத்திருக்கிறேன்", "arrived", undefined],
  ["நுழைவாயிலின் முன் இருக்கிறேன்", "arrived", undefined],
  ["நான் உள்ளே இருக்கிறேன்", "arrived", undefined],
  ["நான் வெளியே இருக்கிறேன்", "arrived", undefined],
  ["நான் வழியில் இருக்கிறேன்", "en_route", undefined],
  ["நாம் வழியில் இருக்கிறோம்", "en_route", undefined],
  ["கிட்டத்தட்ட வந்துவிட்டேன்", "en_route", undefined],
  ["கிட்டத்தட்ட அங்கே இருக்கிறேன்", "en_route", undefined],
  ["கிட்டத்தட்ட இங்கே இருக்கிறேன்", "en_route", undefined],
  ["இப்போதுதான் புறப்பட்டேன்", "en_route", undefined],
  ["நான் டாக்சியில் இருக்கிறேன்", "en_route", undefined],
  ["டாக்சி எடுத்துவிட்டேன்", "en_route", undefined],
  ["விரைவில் வருவேன்", "en_route", undefined],
  ["வந்துகொண்டிருக்கிறேன்", "en_route", undefined],
  ["நான் வழியில் இருக்கிறேன், பத்து நிமிடங்களில்", "en_route", 10],
  ["ஐந்து நிமிடங்களில்", "en_route", 5],
  ["இருபத்தைந்து நிமிடங்களில்", "en_route", 25],
  ["பதினைந்து நிமிடங்களில்", "en_route", 15],
  ["முப்பது நிமிடங்களில்", "en_route", 30],
  ["அரை மணி நேரத்தில்", "en_route", 30],
  ["ஒரு மணி நேரத்தில்", "en_route", 60],
  ["ஒரு நிமிடத்தில்", "en_route", 1],
  ["இரண்டு நிமிடங்களில்", "en_route", 2],
  ["௫ நிமிடங்களில்", "en_route", 5],
  ["௧௦ நிமிடங்களில்", "en_route", 10],
  ["நான் இங்கே இருக்கிறேன், பத்து நிமிடங்களில்", "en_route", 10],
  ["பத்து நிமிடங்களில், நான் இங்கே இருக்கிறேன்", "en_route", 10],
  ["நான் வந்துவிட்டேன், உனக்காகக் காத்திருக்கிறேன்", "arrived", undefined],
  ["நாம் எல்லோரும் ஒன்றாக இருக்கிறோம்", "met", undefined],
  ["பத்து நிமிடங்களில் வந்துவிடுவேன்", "en_route", 10],
  ["இருபது நிமிடங்களில்", "en_route", 20],
  ["நாற்பத்தைந்து நிமிடங்களில்", "en_route", 45],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["நான் இங்கே இல்லை", undefined, undefined],
  ["இந்த இடம் மூடப்பட்டுள்ளது இல்லை", undefined, undefined],
  ["இந்த இடம் மூடப்பட்டுள்ளது ?", undefined, undefined],
  ["இங்கே நிரம்பியுள்ளது ?", undefined, undefined],
  ["அவன் சொல்கிறான் நான் இங்கே இருக்கிறேன்", undefined, undefined],
  ["ஒருவேளை நான் வந்துவிட்டேன்", undefined, undefined],
  ["ஒருவேளை விரைவில் வருவேன் பத்து நிமிடங்களில்", undefined, undefined],
  ["நான் நாளை இங்கே இருக்கிறேன்", undefined, undefined],
  ["நாளை, நான் இங்கே இருக்கிறேன்", undefined, undefined],
  ["நேற்று, இங்கே நிரம்பியுள்ளது", undefined, undefined],
  ["நான் வீட்டில் இருக்கிறேன்", undefined, undefined],
  ["திறந்துள்ளது", undefined, undefined],
  ["மேசை காலியாக உள்ளது", undefined, undefined],
  ["நாம் எப்போது சந்திப்போம் ?", undefined, undefined],
  ["அவன் வந்துவிட்டான்", undefined, undefined],
  ["அவர்கள் வந்துவிட்டார்கள்", undefined, undefined],
  ["அடுத்த வாரம், நான் இங்கே இருக்கிறேன்", undefined, undefined]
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

test.each(["எல்லோரும் இங்கே இருக்கிறார்கள்", "எல்லோரும் வந்துவிட்டார்கள்", "நாம் எல்லோரும் இங்கே இருக்கிறோம்"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
