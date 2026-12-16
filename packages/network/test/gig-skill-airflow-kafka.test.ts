import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("apache airflow and apache kafka read as gig skills like python", () => {
  expect(gig("apache airflow")).toMatchObject({ category: "dev_design", skills: ["airflow"] });
  expect(gig("airflow dag")).toMatchObject({ category: "dev_design", skills: ["airflow"] });
  expect(gig("apache kafka")).toMatchObject({ category: "dev_design", skills: ["kafka"] });
  expect(gig("airflow pipeline and kafka streaming")).toMatchObject({ category: "dev_design", skills: ["airflow", "kafka"] });
  expect(gig("airflow dags")).toMatchObject({ category: "dev_design", skills: ["airflow"] });
  expect(gig("airflow pipelines")).toMatchObject({ category: "dev_design", skills: ["airflow"] });
  expect(gig("airflow schedulers")).toMatchObject({ category: "dev_design", skills: ["airflow"] });
  expect(gig("kafka producers")).toMatchObject({ category: "dev_design", skills: ["kafka"] });
  expect(gig("kafka consumers")).toMatchObject({ category: "dev_design", skills: ["kafka"] });
  expect(gig("kafka brokers")).toMatchObject({ category: "dev_design", skills: ["kafka"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("python developer")).toMatchObject({ category: "dev_design", skills: ["python"] });
  expect(gig("airflow in the room").skills).toBeUndefined();
  expect(gig("a kafka novel").skills).toBeUndefined();
});
