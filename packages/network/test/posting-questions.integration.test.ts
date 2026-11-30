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
  test("a bare start answered field by field asks title, pay, then area and saves on the yes", async () => {
    const { w, postings, last } = world();
    await w.onboard("mgr");
    await w.say("mgr", "We're hiring");
    expect(last()).toBe(POSTING_COPY.askTitle);
    await w.say("mgr", "Data analyst");
    expect(last()).toBe(POSTING_COPY.askPay);
    await w.say("mgr", "$90k-$120k");
    expect(last()).toBe(POSTING_COPY.askArea);
    await w.say("mgr", "Brooklyn");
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
    await w.say("mgr", "We're hiring a data analyst, 0 openings");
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
