// spec/memberAge.md, "Each age statement is a range of possible birth dates"
import { describe, expect, test } from "vitest";
import { birthYearStated } from "../src/classify.ts";

const DAY = 20261222;

describe("a birth year in the member's own words", () => {
  test.each([
    "i was born in 2011", "I was born in 2011 lol", "born 2011", "Born in 2011.", "born in 2011 btw", "yeah born in 2011",
    "my birth year is 2011", "my birth year: 2011", "birth year 2011", "year born: 2011", "my year of birth is 2011", "my birthday is May 2011", "dob 2011",
    "I was actually born May 2011", "i was really born in 2011", "im born in 2011", "I was born on may 5th 2011", "I was born back in 2011", "I was born in the year 2011", "I was  born   in 2011",
    "I was born in early 2011", "I was born in the summer of 2011", "I lied, I was born in 2011", "ok so I was born in 2011 and I love chess", "i was born in 2011 my parents brought me here",
    "I was born in 2011, not 1997", "I'm a 2011 baby", "I'm a 2011 baby lol", "I moved here in 2020 but I was born in 2011", "my dad was born in 1980 and I was born in 2011", "nací en 2011", "nací en mayo de 2011",
    "I was born Dec. 2011", "my birthday is Dec. 5, 2011", "I was born on May 5, 2011", "I was born in 2011 I moved here last year", "I moved here in 2020.\nI was born in 2011",
    "no, I was born in 2011", "I was born in Brooklyn in 2011", "i was born in queens in 2011 lol", "I was born in Ohio in 2011. In 2020 I moved here", "I was born in Bogotá in 2011", "nací en Bogotá en 2011", "my real age is 15 I was born in 2011", "tell Bo I was born in 2011", "tell Bo that I was born in 2011", "friends.help I was born in 2011", "Peon.biz, nací en 2011", "truth is i was born in 2011", "I lied about my age I was born in 2011", "just so you know I was born in 2011", "la verdad nací en 2011", "cuz i was born in 2011", "because I was born in 2011", "honestly i was born in 2011", "im new here, i was born in 2011", "yo nací en 2011", "hola, nací en 2011", "no, nací en 2011",
    "my real birth year is 2011", "my actual birth year is 2011", "yob 2011", "my yob is 2011", "my mom had me in 2011", "my mom had me in May 2011",
  ])("%s", text => {
    expect(birthYearStated(text, DAY)).toEqual({ worstAge: 14, bestAge: 15 });
  });

  test.each([
    "I was born in Ohio. In 2010 I moved to New York", "I was born in Ohio. In 2010 I moved to New York and I run a bakery.", "I was born in Ohio\nIn 2010 I moved here", "I was born in Ohio\r\nIn 2010 I moved here",
    "I was born in Puerto Rico.\nIn 2011 we moved here", "I was born in the Bronx. In 2013 I finished college", "My birthday is in May. In 2012 I started climbing", "My birthday is in May\nIn 2012 I started climbing",
    "My birthday is in Dec. In 2012 I started climbing", "My birthday is May 5. In 2012 I started climbing", "My birthday is May 5, in 2012 I started climbing", "My birthday is in May, in 2012 I started climbing",
    "My birthday is in May, 2012 was my best year", "My birthday is in Dec. 2012 was my best year", "I was born in May.\n2012 was my best year", "I was born in L.A. In 2010 I moved to New York", "I was born in the U.S. In 2010 my family moved",
    "I was born in St. Louis. In 2010 I moved here", "I was born in Ohio! In 2010 I moved here", "I was born in Ohio, in 2010 I moved here", "I was born in Ohio; in 2010 I moved here", "I was born in Ohio - in 2010 I moved here",
    "I was born in Ohio... in 2010 I moved here", "I was born in Ohio.In 2010 I moved here", "I was born in Ohio so in 2010 I moved here", "i was born in ohio in 2010 i moved to new york", "my birthday is in may in 2012 i started climbing", "my birthday is in oct. 2012 i started climbing", "my birthday is in may 2012 i started climbing",
    "I was born in Ohio\n2010 was the year I moved", "I was born\nin 2010 I moved here", "my birth year\n2010 was wild", "Nací en México. En 2010 me mudé aquí", "Nací en mayo. En 2010 me mudé aquí", "Nací en mayo\nEn 2010 me mudé aquí", "nací en Lima en 2010 vine a Nueva York", "nací en Lima y en 2010 me mudé aquí",
    "i was born in ohio in 2010 my husband and i moved to nyc", "I was born in India in 2012 my parents brought me here", "I was born in Ohio in 2012 my job brought me to NYC", "i was born in ohio in 2010 moved to new york", "I'm 29. I was born in Ohio in 2010 my husband and I moved here",
    "i was born in ohio in 2010 we all moved to queens", "i was born in china in 2011 i flew here for school", "i was born in ohio in 2012 mom moved us here", "i was born in ohio in 2012 work brought me here", "i was born in haiti in 2010 the earthquake hit and i came here", "i was born in haiti in 2010 after the earthquake we came here",
    "I was born in New York in 2010 my first book came out", "i was born in ohio around 2010 my husband and i moved here", "i was born may 5 in 2010 my husband and i moved here", "my birthday is may 5 in 2010 we moved here",
    "i was born in ohio in late 2010 we moved here", "I was born in Ohio in the fall of 2012 I moved to NYC", "my birthday is in winter 2012 was cold", "i was born in ohio in 2010 i think we moved here", "i was born in nyc in 2010 and 2012 i had my kids",
    "I was born in Ohio quit drinking in 2012", "I was born in Ohio lost dad in 2012", "I was born in Ohio ran away in 2010", "I was born in Italy found love in 2010", "I was born in India US citizen in 2012", "I was born in Queens moved in 2011",
    "nací en Bogotá llegué aquí en 2010", "nací en Bogotá llegué en 2010", "nací en Bogotá vine en 2010", "nací en México me casé en 2012", "naci en mexico tuve a mi hijo en 2012", "nací en Quito mi hijo en 2012", "nací en Perú llegué a NY en 2010",
    "nací en Santo Domingo llegué en 2010", "nací en la República Dominicana vine en 2010", "nací en Honduras ya en NY en 2010", "nací en Lima en 2010 llegué a Nueva York", "nací en Colombia y en 2012 me casé",
  ])("the year of the next statement is no birth year: %j", text => {
    expect(birthYearStated(text, DAY)).toBeUndefined();
  });

  // Behind other words the year can be a joke, a denial, an event or what somebody else says. With a place it can be the year of the next event.
  test.each([
    "no nací en 2011", "yo no nací en 2011", "no, no nací en 2011", "nunca nací en 2011", "si nací en 2011 estaría en la escuela", "la gente cree que nací en 2011", "mi hijo dice que nací en 2011 jaja", "por qué dice que nací en 2011?", "mi hija naci en 2011",
    "my friend jokes I was born in 2011", "my coworker told me I was born in 2011 and I laughed", "are you saying I was born in 2011?", "maybe I was born in 2011 lol", "tell me I was born in 2011", "not that I was born in 2011", "I typed I was born in 2011 by mistake", "it says my birth year is 2011",
    "as a dad I was born in 2011", "spiritually I was born in 2011", "I was born in Christ in 2011", "I was born in recovery in 2011", "my mom had me in 2011 working weekends at her shop", "my birthday is 2011 themed", "my birthday is may 5 2025", "I was born in 2025", "was born in 2011",
    "I was born in Ohio in 2011, I moved here in 2020", "nací en Lima en 2011, vine sola", "I was born in Queens in 2011 (long story) I moved here", "i was born in brooklyn in 2011, my daughter was too",
  ])("somebody else's words, a figure of speech or an event give no year: %j", text => {
    expect(birthYearStated(text, DAY)).toBeUndefined();
  });

  test.each([["I was born in 1990", 35, 36], ["born 1985", 40, 41], ["I was born in 1990 and had my son in 2011", 35, 36], ["I was born in 2008", 17, 18]])(
    "%s is read as %i or %i", (text, worstAge, bestAge) => {
      expect(birthYearStated(text, DAY)).toEqual({ worstAge, bestAge });
    });

  test.each([
    "my mom had me in the car when we moved in 2011", "her mom had her in 2011", "I was born in Dallas in 1990 and my son in 2011", "my son was born in 2011", "my son, born in 2011, loves soccer", "my daughter's birth year is 2011", "my son's birthday is May 2011", "his birth year is 2011", "both kids were born in 2011",
    "I have a daughter. Born 2011.", "my nephew is a 2011 baby", "I'm a 2011 baby daddy", "I'm a 2011 kid's coach", "I have a 2011 baby at home", "mi hijo nació en 2011",
    "I moved here in 2011", "I've lived here since 2011", "we met in 2011", "I graduated in 2011", "I got married in 2011", "I started my job in 2011", "class of 2011", "I'm class of 2029",
    "born and raised", "born and raised in Queens", "I was born and raised in Queens, moved out in 2011", "I was born in Dallas and moved here in 2011", "I was born in Dallas, left home in 2011", "I was born in Queens moved here in 2011",
    "my company was born in 2011", "the band was born in 2011", "born in 2011, the band toured for years", "Born in 2011, my company now has 20 people", "I was born again in 2011", "I was not born in 2011", "I wasn't born in 2011",
    "I feel like I was born in 2011", "I wish I was born in 2011", "wishing I was born in 2011", "if only I was born in 2011", "if I was born in 2011 I'd be in school", "he said I was born in 2011", "my son wrote \"I was born in 2011\" on the form",
    "my birthday in 2011 was wild", "my last birthday was in 2011", "my birthday is in March 2027", "I was born 2011 miles from here", "I was born in 2030", "I was born in June", "2011", "2011 was a good year",
  ])("%s gives no year", text => {
    expect(birthYearStated(text, DAY)).toBeUndefined();
  });
});

describe("Spanish birth-word/year leads and colon-separated birth-word leads", () => {
  test.each([
    "mi cumpleaños es en mayo 2011",
    "mi cumpleaños es 2011",
    "mi fecha de nacimiento es 2011",
    "mi año de nacimiento es 2011",
    "mi cumpleaños: 2011",
    "mi fecha de nacimiento: 2011",
    "mi año de nacimiento: 2011",
    "my dob: 2011",
    "my dob = 2011",
    "my birthday: May 2011",
    "my bday: 2011",
    "my date of birth: 2011",
    "cumpleaños es 2011",
    "fecha de nacimiento es 2011",
    "hola, fecha de nacimiento es 2011",
    "hola, mi cumpleaños es 2011",
    "sí, mi fecha de nacimiento es 2011",
  ])("reads own birth year: %s", text => {
    expect(birthYearStated(text, DAY)).toEqual({ worstAge: 14, bestAge: 15 });
  });

  test.each([
    "mi cumpleaños es en mayo. En 2012 me mudé aquí",
    "mi fecha de nacimiento es en mayo 2012 cuando me mudé",
    "mi cumpleaños es en mayo, 2012 fue mi mejor año",
    "my dob: 2011 was wild",
    "my birthday: May 2011 was fun",
    "my birthday 2011",
    "My birthday was in May 2018. I celebrated turning 21.",
    "my birthday was May 2011",
    "mi cumpleaños fue en mayo 2018",
    "mi hijo dice que mi cumpleaños es 2011",
    "no es verdad que mi fecha de nacimiento es 2011",
    "mi cumpleaños no es 2011",
    "my dob is not 2011",
    "su fecha de nacimiento es 2011",
    "mi hijo tiene cumpleaños en 2011",
  ])("rejects non-birth or third-party phrasing: %j", text => {
    expect(birthYearStated(text, DAY)).toBeUndefined();
  });
});
