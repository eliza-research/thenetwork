import { describe, expect, test } from "vitest";
import { sharedSentences } from "../src/shared-words.ts";

const read = (text: string, home?: Parameters<typeof sharedSentences>[1]) => sharedSentences(text, home).map(s => [s.topic.replace("Words", ""), s.text]);

describe("the words of a shared-line message and the groups they belong to", () => {
  test("interests, times and places are general words", () => {
    expect(read("I love climbing and bouldering in Greenpoint. I'm free Tuesday evenings. One-on-one is good.")).toEqual([
      ["General", "I love climbing and bouldering in Greenpoint."], ["General", "I'm free Tuesday evenings."], ["General", "One-on-one is good."],
    ]);
    for (const text of ["Tuesdays work for me", "I work out every morning", "I have a peanut allergy", "Find me a climbing partner.", "I'm looking for a running partner"]) {
      expect(read(text), text).toEqual([["General", text]]);
    }
  });

  test("dating words and work words are told apart, sentence by sentence", () => {
    expect(read("I'm a woman looking for men, 30 to 38. I love cooking. I'm a product designer looking for freelance gigs.")).toEqual([
      ["Dating", "I'm a woman looking for men, 30 to 38."], ["General", "I love cooking."], ["Work", "I'm a product designer looking for freelance gigs."],
    ]);
    expect(read("Looking for a boyfriend. Someone kind, 28 to 35, who loves dogs. I also love board games.")).toEqual([
      ["Dating", "Looking for a boyfriend."], ["Dating", "Someone kind, 28 to 35, who loves dogs."], ["General", "I also love board games."],
    ]);
    for (const text of ["I am gay", "I want kids", "I'm single", "My ex was a climber", "I'm a founder looking for a girlfriend", "I'd love to meet a nice guy"]) {
      expect(read(text), text).toEqual([["Dating", text]]);
    }
    for (const text of ["I hire engineers", "I got laid off last month", "I'm raising a seed round", "My startup needs a designer", "I work in climate policy"]) {
      expect(read(text), text).toEqual([["Work", text]]);
    }
  });

  test("general words of a dating or work conversation stay in it", () => {
    expect(read("I love cooking", "DatingWords")).toEqual([["Dating", "I love cooking"]]);
    expect(read("Weekday lunches are best", "WorkWords")).toEqual([["Work", "Weekday lunches are best"]]);
  });

  test("private words and words to forget teach nothing at all", () => {
    for (const text of [
      "Between us, I love salsa dancing.", "Keep this private: I'm into chess", "Private: I play guitar", "Please don't share this but I play guitar",
      "I'm into yoga but don't tell anyone", "Off the record, I love karaoke. Also climbing.", "I love climbing. That's private.", "I like tennis, keep it to yourself",
      "Forget that I like climbing", "Delete what I said about chess", "Never mind the dogs, forget it", "I love climbing but don’t pass that on",
    ]) expect(read(text), text).toEqual([]);
  });

  test("a sentence that teaches nothing does not choose the next sentence's group", () => {
    expect(read("My sister is single. Climbing on Tuesdays is best.")).toEqual([["General", "Climbing on Tuesdays is best."]]);
    expect(read("Are you single? Climbing on Tuesdays is best.")).toEqual([["General", "Climbing on Tuesdays is best."]]);
    expect(read("Looking for a boyfriend. Someone kind who loves dogs.")).toEqual([
      ["Dating", "Looking for a boyfriend."], ["Dating", "Someone kind who loves dogs."],
    ]);
  });

  test("a cofounder goal is not passed on, and the other sentences are", () => {
    expect(read("I'm looking for a co-founder for my startup. I love climbing.")).toEqual([["General", "I love climbing."]]);
  });

  test("questions, reports, thanks, another person's words and a minor's words teach nothing", () => {
    for (const text of ["Do you like climbing?", "Report him", "Block Maya", "She told me to venmo her $50", "My sister loves climbing.", "He's into chess", "thanks!", "Yes", "I'm 15 and I love climbing", "\"I love climbing\" she said"]) {
      expect(read(text), text).toEqual([]);
    }
  });
});
