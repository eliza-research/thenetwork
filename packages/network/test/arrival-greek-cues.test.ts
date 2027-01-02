import { expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

// Greek arrival cues read as their English equivalents,
// one table per state in meetup-coord.ts, mirroring the
// Spanish/Portuguese tables. Greek folds to Latin by
// transliteration inside the reader, since \b is ASCII-only.
// Denials, questions, another person's arrival, past/future
// days and conditions stay no update; almost-arrived reads
// en route, never arrived.
test.each([
  ["το μέρος είναι κλειστό", "venue_closed", undefined],
  ["η καφετέρια είναι κλειστή", "venue_closed", undefined],
  ["το εστιατόριο είναι κλειστό", "venue_closed", undefined],
  ["το μπαρ είναι κλειστό", "venue_closed", undefined],
  ["είναι κλειστό", "venue_closed", undefined],
  ["κλειστά σήμερα", "venue_closed", undefined],
  ["δεν έχει ανοίξει ακόμα", "venue_closed", undefined],
  ["η πόρτα είναι κλειδωμένη", "venue_closed", undefined],
  ["η πινακίδα λέει κλειστά", "venue_closed", undefined],
  ["εδώ είναι γεμάτο", "venue_full", undefined],
  ["είναι γεμάτο", "venue_full", undefined],
  ["δεν υπάρχουν ελεύθερα τραπέζια", "venue_full", undefined],
  ["όλα τα τραπέζια είναι κρατημένα", "venue_full", undefined],
  ["μεγάλη ουρά", "venue_full", undefined],
  ["μία ώρα αναμονή", "venue_full", undefined],
  ["σε βρήκα", "met", undefined],
  ["είμαι μαζί σου", "met", undefined],
  ["είμαστε μαζί", "met", undefined],
  ["καθόμαστε μαζί", "met", undefined],
  ["όλοι είναι εδώ", "met", undefined],
  ["όλοι έφτασαν", "met", undefined],
  ["είμαστε όλοι εδώ", "met", undefined],
  ["δεν μπορώ να σε βρω", "cannot_find", undefined],
  ["δεν σε βλέπω", "cannot_find", undefined],
  ["δεν βλέπω κανέναν", "cannot_find", undefined],
  ["δεν μπορώ να βρω την είσοδο", "cannot_find", undefined],
  ["σε ψάχνω", "cannot_find", undefined],
  ["πού είσαι ?", "cannot_find", undefined],
  ["πού είστε ?", "cannot_find", undefined],
  ["βρήκα τραπέζι", "seated", undefined],
  ["έχουμε τραπέζι", "seated", undefined],
  ["κάθομαι", "seated", undefined],
  ["κάθομαι έξω", "seated", undefined],
  ["καθόμαστε έξω", "seated", undefined],
  ["καθόμαστε", "seated", undefined],
  ["έφτασα", "arrived", undefined],
  ["φτάσαμε", "arrived", undefined],
  ["είμαι εδώ", "arrived", undefined],
  ["είμαστε εδώ", "arrived", undefined],
  ["σε περιμένω", "arrived", undefined],
  ["είμαι μπροστά στην είσοδο", "arrived", undefined],
  ["είμαι μέσα", "arrived", undefined],
  ["είμαι έξω", "arrived", undefined],
  ["είμαι καθ' οδόν", "en_route", undefined],
  ["είμαι στον δρόμο", "en_route", undefined],
  ["είμαστε στον δρόμο", "en_route", undefined],
  ["σχεδόν έφτασα", "en_route", undefined],
  ["σχεδόν εκεί", "en_route", undefined],
  ["μόλις ξεκίνησα", "en_route", undefined],
  ["είμαι σε ταξί", "en_route", undefined],
  ["πήρα ταξί", "en_route", undefined],
  ["θα είμαι εκεί σύντομα", "en_route", undefined],
  ["έρχομαι", "en_route", undefined],
  ["θα είμαι εκεί σύντομα σε δέκα λεπτά", "en_route", 10],
  ["σε πέντε λεπτά", "en_route", 5],
  ["ακόμα δέκα λεπτά", "en_route", 10],
  ["σε είκοσι πέντε λεπτά", "en_route", 25],
  ["σε δώδεκα λεπτά", "en_route", 12],
  ["σε τριάντα λεπτά", "en_route", 30],
  ["σε μισή ώρα", "en_route", 30],
  ["σε μία ώρα", "en_route", 60],
  ["σε μια ώρα", "en_route", 60],
  ["σε 5 λεπτά", "en_route", 5],
  ["είμαι στον δρόμο, ακόμα δέκα λεπτά", "en_route", 10],
  ["είμαι εδώ σε δέκα λεπτά", "en_route", 10],
  ["on my way", "en_route", undefined],
  ["I'm here", "arrived", undefined],
  ["εγώ δεν είμαι εδώ", undefined, undefined],
  ["δεν είναι κλειστό σήμερα", undefined, undefined],
  ["το μέρος είναι κλειστό ?", undefined, undefined],
  ["εδώ είναι γεμάτο ?", undefined, undefined],
  ["αυτή λέει είμαι εδώ", undefined, undefined],
  ["αν έρχομαι", undefined, undefined],
  ["αν θα είμαι εκεί σύντομα σε δέκα λεπτά", undefined, undefined],
  ["είμαι εδώ αύριο", undefined, undefined],
  ["αύριο, είμαι εδώ", undefined, undefined],
  ["εδώ είναι γεμάτο χθες", undefined, undefined],
  ["είμαι στο σπίτι", undefined, undefined],
  ["είναι ανοιχτό", undefined, undefined],
  ["υπάρχουν ελεύθερα τραπέζια", undefined, undefined],
  ["πότε συναντιόμαστε ?", undefined, undefined],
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

test.each(["όλοι είναι εδώ", "όλοι έφτασαν", "είμαστε όλοι εδώ"])(
  "reads a whole-group report in %j",
  body => expect(parseArrivalText(body)).toEqual({ state: "met", wholeRosterMet: true }),
);
