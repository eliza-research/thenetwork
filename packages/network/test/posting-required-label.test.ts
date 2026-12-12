import { describe, expect, it } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`We're hiring a data analyst, $90k-$120k, remote, ${tail}`);
const MUST = [{ skill: "sql", level: 2 }, { skill: "python", level: 2 }];

describe("required label in a posting", () => {
  it("reads required labels like the requirements label", () => {
    expect(post("required: SQL, Python")?.must).toEqual(MUST);
    expect(post("required skills: SQL, Python")?.must).toEqual(MUST);
    expect(post("skills required: SQL, Python")?.must).toEqual(MUST);
    expect(post("requirements: SQL, Python")?.must).toEqual(MUST);
  });

  it("keeps nice-to-have sections and in-section wording as they were", () => {
    expect(post("nice to have: SQL")?.nice).toEqual(["sql"]);
    expect(post("nice to have: SQL")?.must).toBeUndefined();
  });
});
