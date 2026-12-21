import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a registrar gig reads as writing_ops like a bookkeeper gig", () => {
  expect(parseGigPosting("post a gig: need a registrar in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 registrars in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two registrars in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need records registration help in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need record registration help in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need registrar work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need registrar-work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need registrar working in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need registrarwork in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need registrar_work in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a bookkeeper in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a registrar")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three registrars").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no registrars needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no records registration needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no registrar work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not records registration")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not registrar-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not registrarwork").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not registrar_work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a registrarx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need registration help in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a registrar in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two registrars in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a registrar?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
