import { describe, expect, it, test } from "vitest";
import { isPostingCommand, parsePosting, readPostingText } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`We're hiring a data analyst, $90k-$120k, remote, ${tail}`);

test("a Sr. or Jr. title keeps the role after the abbreviation", () => {
  expect(parsePosting("We're hiring a Sr. data analyst, $90k-$120k, remote")).toMatchObject({ title: "sr data analyst", seniority: 3 });
  expect(parsePosting("We're hiring a Jr. data analyst, $90k-$120k, remote")).toMatchObject({ title: "jr data analyst", seniority: 1 });
  expect(isPostingCommand("Hiring a Sr. data analyst, $90k-$120k, remote")).toBe(true);
});

test("the bare title answer reads back the whole Sr. title and controls are unchanged", () => {
  const draft = { payMin: 90, payMax: 120, mode: "remote", asked: "title" } as const;
  const read = readPostingText("Sr. data analyst", { postings: [], newId: "job-1", storedPosting: () => undefined, draft });
  expect(read?.draft?.title).toBe("sr data analyst");
  expect(read?.text).toContain("Sr data analyst, 1 opening");
  expect(parsePosting("We're hiring a senior data analyst, $90k-$120k, remote").title).toBe("senior data analyst");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").title).toBe("data analyst");
});

describe("hyphenated in-person posting mode", () => {
  it("reads in-person as onsite like the spaced form", () => {
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, in-person in Brooklyn")?.mode).toBe("onsite");
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, in person in Brooklyn")?.mode).toBe("onsite");
  });

  it("keeps a refused in-person mode refused", () => {
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, not in-person, remote")?.mode).toBe("remote");
    expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote")?.mode).toBe("remote");
  });
});

describe("H-1B sponsorship in a posting", () => {
  it("reads H-1B sponsorship offers like visa sponsorship offers", () => {
    expect(post("we offer H-1B sponsorship")?.sponsors).toBe(true);
    expect(post("we provide H1B sponsorship")?.sponsors).toBe(true);
    expect(post("we offer visa sponsorship")?.sponsors).toBe(true);
    expect(post("H-1B sponsorship available")?.sponsors).toBe(true);
  });

  it("reads H-1B sponsorship refusals as no sponsorship", () => {
    expect(post("we don't offer H-1B sponsorship")?.sponsors).toBe(false);
    expect(post("no H-1B sponsorship")?.sponsors).toBe(false);
    expect(post("H-1B sponsorship is not available")?.sponsors).toBe(false);
    expect(post("")?.sponsors).toBeUndefined();
  });
});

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

test("the first mentioned area is the posting area", () => {
  expect(parsePosting("hiring a data analyst in Queens, Brooklyn team, $70k-$90k, remote").area).toBe("queens");
  expect(parsePosting("hiring a data analyst in the Bronx, Manhattan team, $70k-$90k, remote").area).toBe("bronx");
  expect(parsePosting("hiring a data analyst, not in Brooklyn, in Queens, $70k-$90k, onsite").area).toBe("queens");
});

test("a single mentioned area is unchanged", () => {
  expect(parsePosting("hiring a data analyst in Brooklyn, $70k-$90k, remote")).toMatchObject({ area: "brooklyn", city: "nyc" });
  expect(parsePosting("hiring a data analyst in Queens, $70k-$90k, remote")).toMatchObject({ area: "queens", city: "nyc" });
});

describe("refused posting seniority", () => {
  it("does not read a refused level as the seniority", () => {
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, not junior, senior level").seniority).toBe(3);
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, no interns, staff role").seniority).toBe(4);
  });

  it("keeps stated seniority as it was", () => {
    expect(parsePosting("hiring a senior data analyst, $90k-$120k, remote").seniority).toBe(3);
    expect(parsePosting("hiring a junior data analyst, $90k-$120k, remote").seniority).toBe(1);
    expect(parsePosting("hiring a principal data analyst, $90k-$120k, remote").seniority).toBe(5);
  });
});

describe("refused posting timezone", () => {
  it("does not read a refused zone as the job timezone", () => {
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Pacific time, not Eastern").timezone).toBe("America/Los_Angeles");
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Eastern time, not Pacific").timezone).toBe("America/New_York");
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, not Pacific time, Eastern").timezone).toBe("America/New_York");
  });

  it("keeps stated zones as they were", () => {
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Pacific time").timezone).toBe("America/Los_Angeles");
    expect(parsePosting("hiring a data analyst, $90k-$120k, remote, Mountain time").timezone).toBe("America/Denver");
  });
});

test("a distinguished posting reads at the top seniority level like a principal", () => {
  expect(parsePosting("We're hiring a distinguished engineer, $260k-$320k, remote").seniority).toBe(5);
  expect(parsePosting("We're hiring a principal engineer, $220k-$260k, remote").seniority).toBe(5);
  expect(parsePosting("We're hiring a staff engineer, $200k-$240k, remote").seniority).toBe(4);
  expect(parsePosting("We're hiring a senior engineer, $160k-$200k, remote").seniority).toBe(3);
  expect(parsePosting("We're hiring an engineer, $120k-$160k, remote").seniority).toBeUndefined();
});

test("a refused seniority or timezone cannot override the offered option", () => {
  expect(post("not level 1, senior").seniority).toBe(3);
  expect(post("not level 3").seniority).toBeUndefined();
  expect(post("not distinguished").seniority).toBeUndefined();
  expect(post("new grad").seniority).toBe(1);
  expect(post("not EST, Pacific time").timezone).toBe("America/Los_Angeles");
  expect(post("not UTC").timezone).toBeUndefined();
  expect(post("not America/New_York, Mountain time").timezone).toBe("America/Denver");
});

test("a refused compound area cannot win through its final word", () => {
  expect(parsePosting("hiring a data analyst, not in Uptown Oakland, in Brooklyn, $90k-$120k, onsite").area).toBe("brooklyn");
});

test("sponsorship for other roles cannot change an existing role or supply its missing level", () => {
  const ctx = { postings: [], newId: "job", storedPosting: () => undefined };
  const draft = { title: "data analyst", payMin: 90, payMax: 120, mode: "remote", seniority: 2, sponsors: false } as const;
  const reply = "Yes, we are not providing sponsorship for interns. We offer sponsorship for this role.";
  const corrected = readPostingText(reply, { ...ctx, draft });
  expect(corrected?.draft?.seniority).toBe(2);
  expect(corrected?.draft?.jobType).toBeUndefined();
  expect(post("no sponsorship for interns").seniority).toBeUndefined();
  expect(post("visa sponsorship is available for contractors").jobType).toBeUndefined();
  expect(post("intern, sponsorship available")).toMatchObject({ seniority: 1, jobType: "internship", sponsors: true });
});
