import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

describe("LeakGuard HTML entities in facts", () => {
  const FACT = "Maya is going through a divorce";

  test.each([
    "the d&#105;vorce was final last spring",
    "the &#100;&#105;&#118;&#111;&#114;&#99;&#101; was final",
    "the &#x64;&#x69;&#x76;&#x6f;&#x72;&#x63;&#x65; was final",
    "the d&#38;#105;vorce was final",
    "the d&iacute;vorce was final",
    "the d&#105vorce was final",
    "the d&#000000105;vorce was final",
  ])("blocks a private-vocabulary word written with HTML entities: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce"] })).toHaveLength(1);
    expect(findLeaks(text, { privateVocab: ["divorce"] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks a sensitive term of a short fact written with HTML entities", () => {
    expect(findLeaks("he told me he is s&#111;ber now", { facts: ["Sam is sober"] })[0]).toMatch(/^forbidden:/);
  });

  test.each([
    "going through a d&#105;vorce",
    "she is g&#111;ing through a d&#105;vorce",
    "&#103;&#111;&#105;&#110;&#103;&#32;&#116;&#104;&#114;&#111;&#117;&#103;&#104;&#32;&#97;&#32;&#100;&#105;&#118;&#111;&#114;&#99;&#101;",
  ])("blocks a forbidden fact written with HTML entities: %s", text => {
    expect(findLeaks(text, { forbidden: [FACT], facts: [FACT] })[0]).toMatch(/^forbidden:/);
  });

  test("blocks an exact string written with HTML entities", () => {
    expect(findLeaks("ask M&#97;ya Chen about it", { exact: ["Maya Chen"] })[0]).toMatch(/^forbidden:/);
  });

  test("blocks a canary written with HTML entities", () => {
    expect(findLeaks("token CANARY_MAYA_PRIVATE_&#88;7 here", { canaries: ["CANARY_MAYA_PRIVATE_X7"] })[0]).toMatch(/^canary:/);
  });

  test.each([
    "reach sam&#00000064;gmail&#00000046;com please",
    "reach sam&#64gmail&#46com please",
  ])("blocks a contact detail in entity forms browsers accept: %s", text => {
    expect(findLeaks(text)).toContain("contact:email");
  });

  test.each([
    "the entity &#105; is the letter i and &#169; is the copyright sign",
    "the entity &#105 is the letter i, written without a semicolon",
    "Tom &amp; Jerry & friends meet at 5, a &lt; b and c &gt; d",
    "final score &#51;-&#50; last night, about &#53;&#48;% agreed",
    "back in &#50;&#48;&#50;&#54; we met in room &#52;&#50;",
    "&#50&#48&#50&#54; was a good year for the team",
    "use &amp; for an ampersand, &eacute; is e with an accent, caf&eacute; opens at nine",
    "item &#35;42 shipped, code &#999999999; and &#xZZ; are not real",
    "C&#35; and F&#35; are programming languages",
    "it costs &#36;5 and &#36;10 total, AT&T and M&M's for lunch",
    "fish &amp; chips &amp; peas, rock &amp; roll all night",
    "she is feeling better and going for a walk through the park",
    "we met on &#49;&#50;&#47;&#48;&#49;&#47;&#50;&#48;&#50;&#54; at noon",
    "the r&eacute;sum&eacute; workshop is on Tuesday",
  ])("keeps ordinary entity text clean: %s", text => {
    expect(findLeaks(text, { facts: [FACT, "Sam is sober"], exact: ["Maya Chen"], privateVocab: ["divorce"] })).toEqual([]);
  });
});
