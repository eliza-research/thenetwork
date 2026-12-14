// A hiring manager who answers each posting question in turn reaches the read-back: the question
// cap stops a draft only when the same field stays missing, never while answers make progress
// (spec/postingPolicy.md, "Job drafts need a title and pay range before read-back"; "A post with a
// workplace needs a supported area").
import { describe, expect, test } from "vitest";
import { POSTING_COPY, type JobPosting } from "../src/jobs.ts";
import { Mini } from "./mini.ts";

const person = (id: string, name: string) => ({
  id, name, age: 30, area: "Greenpoint", interests: ["climbing"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }],
});

function world() {
  const postings: JobPosting[] = [];
  const w = new Mini([person("mgr", "Morgan Lee")], {
    plans: false, hooks: { postings: true }, onPosting: p => postings.push(p),
  });
  const last = () => w.to("mgr").at(-1)?.body ?? "";
  return { w, postings, last };
}

describe("posting questions: progress reaches the read-back", () => {
  test.each([
    ["sponsorship available", "Yes, we aren't offering visa sponsorship", false],
    ["sponsorship available", "Yes, we aren’t sponsoring", false],
    ["no sponsorship", "Yes, we're offering sponsorship", true],
    ["no sponsorship", "Yes, we’re now providing visa sponsorship", true],
    ["no sponsorship", "Yes, we’re sponsoring visas", true],
  ] as const)("a sponsorship correction needs a fresh confirmation: %s → %s", async (initial, correction, sponsors) => {
    const { w, postings, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "We're hiring a data analyst, level 2, $90k-$120k, remote, " + initial);
    expect(last()).toContain(sponsors ? "Visa sponsorship: no." : "Visa sponsorship: yes.");
    await w.say("mgr", correction);
    expect(postings).toHaveLength(0);
    expect(last()).toContain(sponsors ? "Visa sponsorship: yes." : "Visa sponsorship: no.");
    await w.say("mgr", "yes");
    expect(postings).toMatchObject([{ sponsors }]);
  });

  test("a mixed sponsorship reply cannot confirm the old refusal", async () => {
    const { w, postings, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "We're hiring a data analyst, level 2, $90k-$120k, remote, no sponsorship");
    await w.say("mgr", "Yes, we are not providing sponsorship for interns. We offer sponsorship for this role.");
    expect(postings).toHaveLength(0);
    expect(last()).toContain("Reply yes to post it");
    await w.say("mgr", "We offer sponsorship.");
    expect(last()).toContain("Visa sponsorship: yes.");
    await w.say("mgr", "yes");
    expect(postings).toMatchObject([{ sponsors: true }]);
  });

  test("a missing job level blocks publication until the manager supplies and confirms it", async () => {
    const { w, postings, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "We're hiring a line cook, $40k-$50k, hybrid in Mid Beach. Must have food safety level 3");
    expect(last()).toContain("What level");
    await w.say("mgr", "yes");
    expect(postings).toHaveLength(0);
    expect(last()).toContain("What level");
    await w.say("mgr", "2");
    expect(last()).toMatch(/Line cook.*mid-level.*Reply yes/);
    await w.say("mgr", "Yes, level 6");
    expect(last()).toContain("What level");
    expect(postings).toHaveLength(0);
    await w.say("mgr", "role level 3");
    expect(last()).toMatch(/Line cook.*senior.*Reply yes/);
    expect(postings).toHaveLength(0);
    await w.say("mgr", "yes");
    expect(postings).toMatchObject([{ title: "line cook", seniority: 3, must: [{ skill: "food_safety", level: 3 }] }]);
  });

  test("a bare start answered field by field asks title, pay, area, then level and saves on the yes", async () => {
    const { w, postings, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "We're hiring");
    expect(last()).toBe(POSTING_COPY.askTitle);
    await w.say("mgr", "Data analyst");
    expect(last()).toBe(POSTING_COPY.askPay);
    await w.say("mgr", "$90k-$120k");
    expect(last()).toBe(POSTING_COPY.askArea);
    await w.say("mgr", "Brooklyn");
    expect(last()).toBe(POSTING_COPY.askLevel);
    await w.say("mgr", "mid-level");
    expect(last()).toMatch(/Data analyst, 1 opening, \$90k-\$120k a year, onsite in Brooklyn/);
    expect(postings).toHaveLength(0);
    await w.say("mgr", "yes");
    expect(last()).toMatch(/^Posted: data analyst\./);
    expect(postings).toHaveLength(1);
    expect(postings[0]).toMatchObject({ title: "data analyst", payMin: 90, payMax: 120, area: "brooklyn", status: "active" });
  });

  test("an invalid openings count answered in turn still reaches the area question", async () => {
    const { w, postings, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "We're hiring a data analyst, level 2, 0 openings");
    expect(last()).toBe(POSTING_COPY.askPay);
    await w.say("mgr", "$90k-$120k");
    expect(last()).toBe(POSTING_COPY.askOpenings);
    await w.say("mgr", "2");
    expect(last()).toBe(POSTING_COPY.askArea);
    await w.say("mgr", "Brooklyn");
    expect(last()).toMatch(/Data analyst, 2 openings, \$90k-\$120k a year, onsite in Brooklyn/);
    await w.say("mgr", "yes");
    expect(postings).toHaveLength(1);
    expect(postings[0]).toMatchObject({ openings: 2, status: "active" });
  });

  test("the same field left missing on the third ask still drops the draft", async () => {
    const { w, postings, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "We're hiring a data analyst");
    expect(last()).toBe(POSTING_COPY.askPay);
    await w.say("mgr", "Title: office coordinator");
    expect(last()).toBe(POSTING_COPY.askPay);
    await w.say("mgr", "Title: office coordinator");
    expect(last()).toBe(POSTING_COPY.dropped);
    expect(postings).toHaveLength(0);
    expect(w.net.memberList().find(m => m.id === "mgr")?.posting).toBeUndefined();
  });
});
