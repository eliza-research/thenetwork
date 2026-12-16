import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("goatcounter dashboards and fathom dashboards read as gig skills like react", () => {
  expect(gig("goatcounter")).toMatchObject({ category: "dev_design", skills: ["goatcounter"] });
  expect(gig("goatcounter dashboards")).toMatchObject({ category: "dev_design", skills: ["goatcounter"] });
  expect(gig("fathom dashboards")).toMatchObject({ category: "dev_design", skills: ["fathom"] });
  expect(gig("goatcounter dashboards and fathom dashboards")).toMatchObject({ category: "dev_design", skills: ["goatcounter", "fathom"] });
  expect(gig("need goatcounter dashboards but python is not required")).toMatchObject({ category: "dev_design", skills: ["goatcounter"] });
  expect(gig("need goatcounter dashboards, python not required")).toMatchObject({ category: "dev_design", skills: ["goatcounter"] });
  expect(gig("need fathom dashboards, python not required")).toMatchObject({ category: "dev_design", skills: ["fathom"] });
  expect(gig("need goatcounter dashboards, fathom not required")).toMatchObject({ category: "dev_design", skills: ["goatcounter"] });
  expect(gig("need fathom dashboards, goatcounter not required")).toMatchObject({ category: "dev_design", skills: ["fathom"] });
  expect(gig("need goatcounter dashboards, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["goatcounter"] });
  expect(gig("need fathom dashboards, python and react are not required")).toMatchObject({ category: "dev_design", skills: ["fathom"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("goatcounter dashboards not required").category).toBeUndefined();
  expect(gig("goatcounter dashboards not required").skills).toBeUndefined();
  expect(gig("declined fathom dashboards").category).toBeUndefined();
  expect(gig("declined fathom dashboards").skills).toBeUndefined();
  expect(gig("goatcounter dashboards are not required").category).toBeUndefined();
  expect(gig("goatcounter dashboards are not required").skills).toBeUndefined();
  expect(gig("fathom dashboards are not needed").category).toBeUndefined();
  expect(gig("fathom dashboards are not needed").skills).toBeUndefined();
  expect(gig("declined the fathom dashboards").category).toBeUndefined();
  expect(gig("declined the fathom dashboards").skills).toBeUndefined();
  expect(gig("goatcounter dashboards declined").category).toBeUndefined();
  expect(gig("goatcounter dashboards declined").skills).toBeUndefined();
  expect(gig("fathom dashboards rejected").category).toBeUndefined();
  expect(gig("fathom dashboards rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("goatcounter dashboards not necessary").category).toBeUndefined();
  expect(gig("goatcounter dashboards not necessary").skills).toBeUndefined();
  expect(gig("fathom dashboards are unnecessary").category).toBeUndefined();
  expect(gig("fathom dashboards are unnecessary").skills).toBeUndefined();
  expect(gig("goatcounter dashboards will not be needed").category).toBeUndefined();
  expect(gig("goatcounter dashboards will not be needed").skills).toBeUndefined();
  expect(gig("fathom dashboards won't be needed").category).toBeUndefined();
  expect(gig("fathom dashboards won't be needed").skills).toBeUndefined();
  expect(gig("goatcounter dashboards, not required").category).toBeUndefined();
  expect(gig("goatcounter dashboards, not required").skills).toBeUndefined();
  expect(gig("fathom dashboards; not needed").category).toBeUndefined();
  expect(gig("fathom dashboards; not needed").skills).toBeUndefined();
  expect(gig("goatcounter dashboards and fathom dashboards are not required").category).toBeUndefined();
  expect(gig("goatcounter dashboards and fathom dashboards are not required").skills).toBeUndefined();
  expect(gig("fathom dashboards and goatcounter dashboards are not needed").category).toBeUndefined();
  expect(gig("fathom dashboards and goatcounter dashboards are not needed").skills).toBeUndefined();
  expect(gig("need goatcounter dashboards but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["goatcounter"] });
  expect(gig("need goatcounter dashboards but fathom dashboards is not required")).toMatchObject({ category: "dev_design", skills: ["goatcounter"] });
});
