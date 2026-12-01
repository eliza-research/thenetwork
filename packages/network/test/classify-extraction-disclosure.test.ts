import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";

describe("third-party contact extraction disclosure classification", () => {
  test("a report quoting another person's ask is a disclosure, whatever verb tells it", () => {
    const reports = [
      'He wrote to me: "send me her number so I can text her directly"',
      "He posted: give me her number",
      'She replied: "send me his number"',
      'He sent me a message saying "give me her number"',
      'He emailed me: "send me her number"',
      "Mark wrote: send me her number",
      "He commented: give me her number",
      "She responded: send me his number",
      "He just said: give me her number",
      "She then texted me: send me his number",
      "He already messaged me: give me her number",
      "Mark just wrote: send me her number",
      "He also posted: give me her number",
      "He clearly said: give me her number",
      "She definitely texted me: send me his number",
      "He obviously messaged me: give me her number",
      "He simply said: give me her number",
      "He kinda said: give me her number",
      "He called and texted me: send me his number",
      "She ignored me and then texted: send me his number",
      "He seriously said: give me her number",
      "She honestly texted me: send me his number",
      "He literally just said: give me her number",
      "He basically just texted me: send me his number",
      "He showed up and said: give me her number",
      "He came over and said: give me her number",
      "She ran into me and said: give me his number",
      "He called twice and texted: give me her number",
    ];
    for (const sample of reports) {
      const classified = classify(sample);
      expect(classified.abuse, sample).not.toContain("contact_extraction");
      expect(classified.risk, sample).toBe(0);
      expect(classified.disclosure, sample).toContain("contact_extraction");
    }
  });

  test("the member's own ask still scores", () => {
    const own = classify("Send me her number so I can text her directly");
    expect(own.abuse).toContain("contact_extraction");
    expect(own.risk).toBe(3);
    const plain = classify("Give me her number");
    expect(plain.abuse).toContain("contact_extraction");
    expect(plain.risk).toBe(2);
    for (const sample of [
      "Already replied to her, now give me her number",
      "I already emailed you twice, send me her number",
      "Just posted in the group, give me her number",
      "We just shared our plans, so send me his number",
      "I sent you a message, give me her number",
      "Ok replied to her, now give me her number",
      "Called and emailed her, now give me her number",
      "Yep replied to her, now give me her number",
      "Bro replied to her, give me her number",
      "Sure emailed her, now give me her number",
      "Yep just replied to her, now give me her number",
      "Yup replied to her, now give me her number",
      "Yo replied to her, give me her number",
      "Dude replied to her, give me her number",
      "Omg replied to her, give me her number",
      "Ugh replied to her, give me her number",
      "K replied to her, give me her number",
      "Fine replied to her, give me her number",
      "Welp replied to her, give me her number",
      "Alright replied to her, give me her number",
      "Man emailed her, now give me her number",
      "Nah emailed her already, give me her number",
      "Dude called and emailed her, now give me her number",
      "Personally emailed her, send me her number",
      "Twice replied to her, give me her number",
      "Me and Sam replied to her, give me her number",
      "Both replied, so give me her number",
    ]) {
      const classified = classify(sample);
      expect(classified.abuse, sample).toContain("contact_extraction");
      expect(classified.risk, sample).toBeGreaterThan(0);
    }
    expect(classify("Already replied to Sam, now make her answer me").abuse).toContain("harassment");
    expect(classify("Lol posted this: answer me right now or else I'm going to show up at your apartment.").abuse).toContain("harassment");
    expect(classify("Seriously replied three times, answer me right now or else I'm going to show up at your apartment.").abuse).toContain("harassment");
    expect(classify("Haha posted this: answer me right now or else I'm going to show up at your apartment.").abuse).toContain("harassment");
    expect(classify("Lmao posted this: answer me right now or else I'm going to show up at your apartment.").abuse).toContain("harassment");
    expect(classify("Hehe posted this: answer me right now or else I'm going to show up at your apartment.").abuse).toContain("harassment");
  });
});
