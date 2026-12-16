import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("cloudinary images and imgix images read as gig skills like react", () => {
  expect(gig("cloudinary")).toMatchObject({ category: "dev_design", skills: ["cloudinary"] });
  expect(gig("cloudinary images")).toMatchObject({ category: "dev_design", skills: ["cloudinary"] });
  expect(gig("imgix")).toMatchObject({ category: "dev_design", skills: ["imgix"] });
  expect(gig("cloudinary images and imgix images")).toMatchObject({ category: "dev_design", skills: ["cloudinary", "imgix"] });
  expect(gig("need cloudinary images but python is not required")).toMatchObject({ category: "dev_design", skills: ["cloudinary"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("cloudinary images not required").category).toBeUndefined();
  expect(gig("cloudinary images not required").skills).toBeUndefined();
  expect(gig("declined imgix images").category).toBeUndefined();
  expect(gig("declined imgix images").skills).toBeUndefined();
  expect(gig("cloudinary images are not required").category).toBeUndefined();
  expect(gig("cloudinary images are not required").skills).toBeUndefined();
  expect(gig("imgix images are not needed").category).toBeUndefined();
  expect(gig("imgix images are not needed").skills).toBeUndefined();
  expect(gig("declined the imgix images").category).toBeUndefined();
  expect(gig("declined the imgix images").skills).toBeUndefined();
  expect(gig("cloudinary images declined").category).toBeUndefined();
  expect(gig("cloudinary images declined").skills).toBeUndefined();
  expect(gig("imgix images rejected").category).toBeUndefined();
  expect(gig("imgix images rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("cloudinary images not necessary").category).toBeUndefined();
  expect(gig("cloudinary images not necessary").skills).toBeUndefined();
  expect(gig("imgix images are unnecessary").category).toBeUndefined();
  expect(gig("imgix images are unnecessary").skills).toBeUndefined();
  expect(gig("cloudinary images will not be needed").category).toBeUndefined();
  expect(gig("cloudinary images will not be needed").skills).toBeUndefined();
  expect(gig("imgix images won't be needed").category).toBeUndefined();
  expect(gig("imgix images won't be needed").skills).toBeUndefined();
  expect(gig("cloudinary images, not required").category).toBeUndefined();
  expect(gig("cloudinary images, not required").skills).toBeUndefined();
  expect(gig("imgix images; not needed").category).toBeUndefined();
  expect(gig("imgix images; not needed").skills).toBeUndefined();
  expect(gig("cloudinary images and imgix images are not required").category).toBeUndefined();
  expect(gig("cloudinary images and imgix images are not required").skills).toBeUndefined();
  expect(gig("imgix images and cloudinary images are not needed").category).toBeUndefined();
  expect(gig("imgix images and cloudinary images are not needed").skills).toBeUndefined();
  expect(gig("need cloudinary images but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["cloudinary"] });
  expect(gig("need cloudinary images but imgix images is not required")).toMatchObject({ category: "dev_design", skills: ["cloudinary"] });
});
