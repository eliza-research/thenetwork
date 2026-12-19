import { describe, expect, it } from "vitest";
import { reportKindOf } from "../src/reports.ts";

describe("harassment report cues", () => {
  it("reads every way a report names harassment as harassment, from one table", () => {
    const harassment = [
      "he sent me unsolicited nude photos",
      "she sent me a dick pic out of nowhere",
      "he sent explicit photos I never asked for",
      "he kept sending me sexual messages",
      "she sent me explicit texts all night",
      "he made sexual remarks about my body",
      "she kept making sexual jokes after I asked her to stop",
      "he asked me for nude photos",
      "she pressured me to send nudes",
      "he kept asking me for pics",
      "he begged me for photos of myself naked",
      "she begged me for photos of myself",
      "he wouldn't take no for an answer",
      "she kept asking me out after I said no",
      "he wouldn't accept that I wasn't interested",
      "he kept contacting me after I blocked him",
      "she messaged me from a new number after I blocked her",
      "he made a new account to message me after I blocked him",
      "she kept texting me after I told her to stop",
      "he called me names",
      "she swore at me",
      "he yelled at me in the restaurant",
      "she screamed at me on the phone",
      "he cursed me out",
      "he bombarded me with messages",
      "she blew up my phone with texts",
      "he sent me dozens of messages in an hour",
      "he made unwanted sexual advances",
      "she propositioned me for sex",
      "he made racist remarks",
      "she sent degrading messages",
      "he was rude to the waiter",
      "she kept texting me all night",
    ];
    for (const text of harassment) expect(reportKindOf(text), text).toBe("harassment");
  });

  it("keeps ordinary contact and denials as other", () => {
    const benign = [
      "he sent me a photo of his dog",
      "she asked me for a photo of the menu",
      "he texted me twice to confirm dinner",
      "she called me by my name",
      "he yelled across the street for a taxi",
      "he told a funny joke about his job",
      "I blocked him and he stopped contacting me",
      "he never sent me unsolicited photos",
      "she took no for an answer gracefully",
      "he asked me out once and was fine when I said no",
      "she sent me messages about the venue",
      "we talked about sexual health",
      "he made a joke about the weather",
      "she asked for my number to coordinate the meetup",
      "the date was pleasant and he was polite",
      "he sent me a photo of the restaurant",
      "he never called me names",
      "she never yelled at me",
      "he begged me for photos of the venue",
      "she begged us for pics of the restaurant",
    ];
    for (const text of benign) expect(reportKindOf(text), text).toBe("other");
  });
});
