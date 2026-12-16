import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("lightningcss styles and unocss utilities read as gig skills like react", () => {
  expect(gig("lightningcss")).toMatchObject({ category: "dev_design", skills: ["lightningcss"] });
  expect(gig("lightningcss styles")).toMatchObject({ category: "dev_design", skills: ["lightningcss"] });
  expect(gig("unocss")).toMatchObject({ category: "dev_design", skills: ["unocss"] });
  expect(gig("lightningcss styles and unocss utilities")).toMatchObject({ category: "dev_design", skills: ["lightningcss", "unocss"] });
  expect(gig("need lightningcss styles but python is not required")).toMatchObject({ category: "dev_design", skills: ["lightningcss"] });
  expect(gig("need lightningcss styles, python not required")).toMatchObject({ category: "dev_design", skills: ["lightningcss"] });
  expect(gig("need unocss utilities, python not required")).toMatchObject({ category: "dev_design", skills: ["unocss"] });
  expect(gig("need lightningcss styles, unocss not required")).toMatchObject({ category: "dev_design", skills: ["lightningcss"] });
  expect(gig("need unocss utilities, lightningcss not required")).toMatchObject({ category: "dev_design", skills: ["unocss"] });
  expect(gig("need lightningcss styles, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["lightningcss"] });
  expect(gig("need unocss utilities, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["unocss"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("lightningcss styles not required").category).toBeUndefined();
  expect(gig("lightningcss styles not required").skills).toBeUndefined();
  expect(gig("declined unocss utilities").category).toBeUndefined();
  expect(gig("declined unocss utilities").skills).toBeUndefined();
  expect(gig("lightningcss styles are not required").category).toBeUndefined();
  expect(gig("lightningcss styles are not required").skills).toBeUndefined();
  expect(gig("unocss utilities are not needed").category).toBeUndefined();
  expect(gig("unocss utilities are not needed").skills).toBeUndefined();
  expect(gig("declined the unocss utilities").category).toBeUndefined();
  expect(gig("declined the unocss utilities").skills).toBeUndefined();
  expect(gig("lightningcss styles declined").category).toBeUndefined();
  expect(gig("lightningcss styles declined").skills).toBeUndefined();
  expect(gig("unocss utilities rejected").category).toBeUndefined();
  expect(gig("unocss utilities rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("lightningcss styles not necessary").category).toBeUndefined();
  expect(gig("lightningcss styles not necessary").skills).toBeUndefined();
  expect(gig("unocss utilities are unnecessary").category).toBeUndefined();
  expect(gig("unocss utilities are unnecessary").skills).toBeUndefined();
  expect(gig("lightningcss styles will not be needed").category).toBeUndefined();
  expect(gig("lightningcss styles will not be needed").skills).toBeUndefined();
  expect(gig("unocss utilities won't be needed").category).toBeUndefined();
  expect(gig("unocss utilities won't be needed").skills).toBeUndefined();
  expect(gig("lightningcss styles, not required").category).toBeUndefined();
  expect(gig("lightningcss styles, not required").skills).toBeUndefined();
  expect(gig("unocss utilities; not needed").category).toBeUndefined();
  expect(gig("unocss utilities; not needed").skills).toBeUndefined();
  expect(gig("lightningcss styles and unocss utilities are not required").category).toBeUndefined();
  expect(gig("lightningcss styles and unocss utilities are not required").skills).toBeUndefined();
  expect(gig("unocss utilities and lightningcss styles are not needed").category).toBeUndefined();
  expect(gig("unocss utilities and lightningcss styles are not needed").skills).toBeUndefined();
  expect(gig("need lightningcss styles but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["lightningcss"] });
  expect(gig("need lightningcss styles but unocss utilities is not required")).toMatchObject({ category: "dev_design", skills: ["lightningcss"] });
});
