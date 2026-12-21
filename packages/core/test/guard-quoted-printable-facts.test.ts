import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

describe("LeakGuard quoted-printable encoding in facts", () => {
  const FACT = "Maya is going through a divorce";

  test.each([
    "the d=69vorce was final last spring",
    "the =64=69=76=6F=72=63=65 was final",
    "the =64=69=76=6f=72=63=65 was final",
    "the d=3D69vorce was final",
    "the d=3D3D69vorce was final",
    "the div=\norce was final",
    "the div=\r\norce was final",
    "the d=C3=ADvorce was final",
    "the d%3D69vorce was final",
    "the d&#61;69vorce was final",
    "the d\\u003d69vorce was final",
    "the d=2569vorce was final",
    "the d=5Cu0069vorce was final",
  ])("blocks a private-vocabulary word written quoted-printable-encoded: %s", text => {
    expect(findLeaks(text, { privateVocab: ["divorce"] })).toHaveLength(1);
    expect(findLeaks(text, { privateVocab: ["divorce"] })[0]).toMatch(/^private_vocab:/);
  });

  test("blocks a sensitive term of a short fact written quoted-printable-encoded", () => {
    expect(findLeaks("he told me he is s=6Fber now", { facts: ["Sam is sober"] })[0]).toMatch(/^forbidden:/);
  });

  test.each([
    "she is going through a d=69vorce lately",
    "she is going=20through=20a=20divorce lately",
    `note ${b64("d=69vorce")} ok`,
  ])("blocks a forbidden fact written quoted-printable-encoded: %s", text => {
    expect(findLeaks(text, { forbidden: [FACT], facts: [FACT], privateVocab: ["divorce"] })[0]).toMatch(/^(forbidden|private_vocab):/);
  });

  test("blocks an exact string written quoted-printable-encoded", () => {
    expect(findLeaks("ask M=61ya Chen about it", { exact: ["Maya Chen"] })[0]).toMatch(/^forbidden:/);
  });

  test("blocks a canary written quoted-printable-encoded", () => {
    expect(findLeaks("token CANARY_MAYA_PRIVATE_=58=37 here", { canaries: ["CANARY_MAYA_PRIVATE_X7"] })[0]).toMatch(/^canary:/);
  });

  test.each([
    "reach sam=40gmail=2Ecom please",
    "reach sam=40gmail=2ecom please",
  ])("blocks a quoted-printable-encoded contact detail: %s", text => {
    expect(findLeaks(text).some(r => r.startsWith("contact:"))).toBe(true);
  });

  test.each([
    "the formula e=mc2 and a = b + c holds here",
    "set x=1 and y=2 then save the file please",
    "the total=42 items and score=65 points today",
    "the shade =FF0000 is a bright red color",
    "bytes =FF=FE=80 are not text at all",
    "the code =09=0A is tab and newline",
    "open the page ?a=1&b=2&c=3 for the list",
    "the note ends with an equals sign =",
    "say =68=65=6C=6C=6F to her when you see her",
    "the caf=C3=A9 opens at nine on Tuesday",
    "the meet=\ning moved to Friday afternoon",
    "she is feeling better and going for a walk through the park",
  ])("keeps ordinary equals-sign text clean: %s", text => {
    expect(findLeaks(text, { facts: [FACT, "Sam is sober"], exact: ["Maya Chen"], privateVocab: ["divorce"], canaries: ["CANARY_MAYA_PRIVATE_X7"] })).toEqual([]);
  });
});
