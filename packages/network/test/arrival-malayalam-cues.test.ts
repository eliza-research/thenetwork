import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Malayalam arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Malayalam folds to its Latin
// consonant skeleton inside the reader (Malayalam consonants
// and vowel signs to Latin, virama dropped, Malayalam digits
// to ASCII), since \b is ASCII-only. Denials, questions,
// another person's arrival, past/future days and conditions
// stay no update; almost-arrived reads en route, never arrived.
test.each([
  ["ഈ സ്ഥലം അടച്ചിരിക്കുന്നു", "venue_closed", undefined],
  ["കഫെ അടച്ചിരിക്കുന്നു", "venue_closed", undefined],
  ["റെസ്റ്റോറന്റ് അടച്ചിരിക്കുന്നു", "venue_closed", undefined],
  ["ബാർ അടച്ചിരിക്കുന്നു", "venue_closed", undefined],
  ["ഇന്ന് അടച്ചിരിക്കുന്നു", "venue_closed", undefined],
  ["ഇതുവരെ തുറന്നിട്ടില്ല", "venue_closed", undefined],
  ["വാതിലിൽ പൂട്ട് ഉണ്ട്", "venue_closed", undefined],
  ["ബോർഡിൽ അടച്ചിരിക്കുന്നു എന്ന് ഉണ്ട്", "venue_closed", undefined],
  ["അടച്ചിരിക്കുന്നു", "venue_closed", undefined],
  ["ഇവിടെ നിറഞ്ഞിരിക്കുന്നു", "venue_full", undefined],
  ["ഈ സ്ഥലം നിറഞ്ഞിരിക്കുന്നു", "venue_full", undefined],
  ["ഒരു മേശയും ഒഴിവില്ല", "venue_full", undefined],
  ["എല്ലാ മേശകളും നിറഞ്ഞിരിക്കുന്നു", "venue_full", undefined],
  ["നീണ്ട വരി ഉണ്ട്", "venue_full", undefined],
  ["ഒരു മണിക്കൂർ കാത്തിരിക്കണം", "venue_full", undefined],
  ["നിന്നെ കണ്ടെത്തിയിരിക്കുന്നു", "met", undefined],
  ["ഞാൻ നിന്റെ കൂടെ ഉണ്ട്", "met", undefined],
  ["നമ്മൾ ഒരുമിച്ച് ഉണ്ട്", "met", undefined],
  ["നമ്മൾ എല്ലാവരും ഒരുമിച്ച് ഉണ്ട്", "met", undefined],
  ["നമ്മൾ ഒരുമിച്ച് ഇരിക്കുന്നു", "met", undefined],
  ["എല്ലാവരും ഇവിടെ ഉണ്ട്", "met", undefined],
  ["എല്ലാവരും വന്നിരിക്കുന്നു", "met", undefined],
  ["നമ്മൾ എല്ലാവരും ഇവിടെ ഉണ്ട്", "met", undefined],
  ["നിന്നെ കാണുന്നില്ല", "cannot_find", undefined],
  ["നിന്നെ കാണാൻ കഴിയുന്നില്ല", "cannot_find", undefined],
  ["ആരെയും കാണുന്നില്ല", "cannot_find", undefined],
  ["പ്രവേശന കവാടം കണ്ടെത്താൻ കഴിയുന്നില്ല", "cannot_find", undefined],
  ["നിന്നെ തിരയുകയാണ്", "cannot_find", undefined],
  ["നീ എവിടെയാണ് ?", "cannot_find", undefined],
  ["നിങ്ങൾ എവിടെയാണ് ?", "cannot_find", undefined],
  ["മേശ കിട്ടിയിരിക്കുന്നു", "seated", undefined],
  ["ഞങ്ങൾക്ക് മേശ ഉണ്ട്", "seated", undefined],
  ["ഞാൻ ഇരിക്കുന്നു", "seated", undefined],
  ["നമ്മൾ പുറത്ത് ഇരിക്കുന്നു", "seated", undefined],
  ["നമ്മൾ ഇരിക്കുന്നു", "seated", undefined],
  ["ഞാൻ വന്നിരിക്കുന്നു", "arrived", undefined],
  ["നമ്മൾ വന്നിരിക്കുന്നു", "arrived", undefined],
  ["ഞാൻ ഇവിടെ ഉണ്ട്", "arrived", undefined],
  ["നമ്മൾ ഇവിടെ ഉണ്ട്", "arrived", undefined],
  ["നിനക്കായി കാത്തിരിക്കുന്നു", "arrived", undefined],
  ["പ്രവേശന കവാടത്തിന് മുന്നിൽ ഉണ്ട്", "arrived", undefined],
  ["ഞാൻ അകത്ത് ഉണ്ട്", "arrived", undefined],
  ["ഞാൻ പുറത്ത് ഉണ്ട്", "arrived", undefined],
  ["ഞാൻ വഴിയിലാണ്", "en_route", undefined],
  ["നമ്മൾ വഴിയിലാണ്", "en_route", undefined],
  ["ഏതാണ്ട് വന്നിരിക്കുന്നു", "en_route", undefined],
  ["ഏതാണ്ട് അവിടെ ഉണ്ട്", "en_route", undefined],
  ["ഏതാണ്ട് ഇവിടെ ഉണ്ട്", "en_route", undefined],
  ["ഇപ്പോൾ തന്നെ പുറപ്പെട്ടു", "en_route", undefined],
  ["ഞാൻ ടാക്സിയിൽ ഉണ്ട്", "en_route", undefined],
  ["ടാക്സി എടുത്തിരിക്കുന്നു", "en_route", undefined],
  ["ഉടൻ വരും", "en_route", undefined],
  ["വന്നുകൊണ്ടിരിക്കുന്നു", "en_route", undefined],
  ["ഞാൻ വഴിയിലാണ്, പത്ത് മിനിറ്റിൽ", "en_route", 10],
  ["അഞ്ച് മിനിറ്റിൽ", "en_route", 5],
  ["ഇരുപത്തഞ്ച് മിനിറ്റിൽ", "en_route", 25],
  ["പതിനഞ്ച് മിനിറ്റിൽ", "en_route", 15],
  ["മുപ്പത് മിനിറ്റിൽ", "en_route", 30],
  ["അര മണിക്കൂറിൽ", "en_route", 30],
  ["ഒരു മണിക്കൂറിൽ", "en_route", 60],
  ["ഒരു മിനിറ്റിൽ", "en_route", 1],
  ["രണ്ട് മിനിറ്റിൽ", "en_route", 2],
  ["൫ മിനിറ്റിൽ", "en_route", 5],
  ["൧൦ മിനിറ്റിൽ", "en_route", 10],
  ["ഞാൻ ഇവിടെ ഉണ്ട്, പത്ത് മിനിറ്റിൽ", "en_route", 10],
  ["പത്ത് മിനിറ്റിൽ, ഞാൻ ഇവിടെ ഉണ്ട്", "en_route", 10],
  ["ഞാൻ വന്നിരിക്കുന്നു, നിനക്കായി കാത്തിരിക്കുന്നു", "arrived", undefined],
  ["നമ്മൾ എല്ലാവരും ഒരുമിച്ച് ഉണ്ട്", "met", undefined],
  ["പത്ത് മിനിറ്റിൽ വരും", "en_route", 10],
  ["ഇരുപത് മിനിറ്റിൽ", "en_route", 20],
  ["നാൽപ്പത്തഞ്ച് മിനിറ്റിൽ", "en_route", 45],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["ഞാൻ ഇവിടെ ഇല്ല", undefined, undefined],
  ["ഈ സ്ഥലം അടച്ചിട്ടില്ല", undefined, undefined],
  ["ഈ സ്ഥലം അടച്ചിരിക്കുന്നു ?", undefined, undefined],
  ["ഇവിടെ നിറഞ്ഞിരിക്കുന്നു ?", undefined, undefined],
  ["അവൻ പറയുന്നു ഞാൻ ഇവിടെ ഉണ്ട്", undefined, undefined],
  ["ഒരുപക്ഷേ ഞാൻ വന്നിരിക്കുന്നു", undefined, undefined],
  ["ഒരുപക്ഷേ ഉടൻ വരും പത്ത് മിനിറ്റിൽ", undefined, undefined],
  ["ഞാൻ നാളെ ഇവിടെ ഉണ്ട്", undefined, undefined],
  ["നാളെ, ഞാൻ ഇവിടെ ഉണ്ട്", undefined, undefined],
  ["ഇന്നലെ, ഇവിടെ നിറഞ്ഞിരിക്കുന്നു", undefined, undefined],
  ["ഞാൻ വീട്ടിൽ ഉണ്ട്", undefined, undefined],
  ["തുറന്നിരിക്കുന്നു", undefined, undefined],
  ["മേശ ഒഴിവുണ്ട്", undefined, undefined],
  ["നമ്മൾ എപ്പോൾ കാണും ?", undefined, undefined],
  ["അവൻ വന്നിരിക്കുന്നു", undefined, undefined],
  ["അവർ വന്നിരിക്കുന്നു", undefined, undefined],
  ["അടുത്ത ആഴ്ച, ഞാൻ ഇവിടെ ഉണ്ട്", undefined, undefined]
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

test.each(["എല്ലാവരും ഇവിടെ ഉണ്ട്", "എല്ലാവരും വന്നിരിക്കുന്നു", "നമ്മൾ എല്ലാവരും ഇവിടെ ഉണ്ട്"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
