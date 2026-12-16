import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("smartsheet dashboards and coda docs read as ops gig skills like copywriter", () => {
  expect(gig("smartsheet")).toMatchObject({ category: "writing_ops", skills: ["smartsheet"] });
  expect(gig("smartsheet dashboards")).toMatchObject({ category: "writing_ops", skills: ["smartsheet"] });
  expect(gig("coda docs")).toMatchObject({ category: "writing_ops", skills: ["coda_docs"] });
  expect(gig("smartsheet sheets and coda documents")).toMatchObject({ category: "writing_ops", skills: ["smartsheet", "coda_docs"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("copywriter")).toMatchObject({ category: "writing_ops", skills: ["copywriting"] });
  expect(gig("coda").skills).toBeUndefined();
});
