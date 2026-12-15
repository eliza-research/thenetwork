import { expect, test } from "vitest";
import { parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("computer repair and tech support gigs read as dev_design like developer gigs", () => {
  expect(parseGigPosting("post a gig: need computer repair help, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need tech support for my laptop, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need technical support, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need IT help setting up wifi, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need IT support, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need a computer technician, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need 2 computer technicians, $50/hr").category).toBe("dev_design");
});

test("tech support offerers are recognised like other trade offerers", () => {
  expect(parseNaturalGigIntent("I'm a computer technician offering computer repair")).toMatchObject({ side: "offering", category: "dev_design" });
  expect(parseNaturalGigIntent("I'm a tech support specialist offering help")).toMatchObject({ side: "offering", category: "dev_design" });
  expect(parseNaturalGigIntent("I'm offering tech support services")).toMatchObject({ side: "offering", category: "dev_design" });
  expect(parseNaturalGigIntent("I'm offering IT help")).toMatchObject({ side: "offering", category: "dev_design" });
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a developer, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need sound tech for a show, $50/hr").category).toBe("audio_video");
  expect(parseGigPosting("post a gig: need a nail technician, $50/hr").category).toBeUndefined();
  expect(parseNaturalGigIntent("I'm a mechanic offering car repair")).toMatchObject({ side: "offering" });
  expect(parseNaturalGigIntent("I'm offering cleaning services")).toMatchObject({ side: "offering" });
});
