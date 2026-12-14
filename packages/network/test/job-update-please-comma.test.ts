import { describe, expect, it } from "vitest";
import { businessSeats } from "@thenetwork/engine";
import { isPostingCommand, postingFacts, POSTING_COPY, type JobPosting } from "../src/jobs.ts";
import { Mini } from "./mini.ts";

describe('job-post updates beginning "Please,"', () => {
  it.each([
    "Please, update my data analyst post: 3 openings",
    "Please, change the pay on my data analyst post",
    "Please, update the job",
  ])("accepts %s", (body) => {
    expect(isPostingCommand(body)).toBe(true);
  });

  it.each([
    "Please, don't update my data analyst post: 3 openings",
    "Please, update my data analyst post: 3 openings. Actually don’t update it",
    "Please, change the pay on my data analyst post to $100k-$130k. Never mind.",
    "Please, edit my data analyst posting: 3 openings, please don't",
    "Please, update my data analyst post? I'm just asking.",
    "Please, change my mind about the data analyst posting",
  ])("ignores %s", body => {
    expect(isPostingCommand(body)).toBe(false);
  });

  it("drops an update the manager retracts and saves only freshly confirmed edits", async () => {
    const saved: JobPosting[] = [];
    const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30, area: "Greenpoint", interests: ["climbing"], skills: ["sql"] }], {
      plans: false, hooks: { postings: true }, onPosting: p => { saved.push(p); },
    });
    await w.onboard("mgr");
    const say = (body: string) => w.say("mgr", body);
    await say("We're hiring a data analyst, $90k-$120k, remote");
    expect(w.to("mgr").at(-1)?.body).toBe(POSTING_COPY.askLevel);
    await say("mid-level");
    expect(saved).toHaveLength(0);
    await say("yes");
    expect(saved).toHaveLength(1);
    const facts = postingFacts(saved[0]!);
    const view = businessSeats({
      members: [...w.members], intents: [...w.intents, facts.intent], facets: [...w.facets, ...facts.facets],
      presence: [...w.presence], edges: [...w.edges],
    });
    w.members.splice(0, w.members.length, ...view.members);
    w.intents.splice(0, w.intents.length, ...view.intents);
    w.facets.splice(0, w.facets.length, ...view.facets);

    const command = "Please, update my data analyst post: 3 openings";
    for (const refusal of [
      "Yes, please don’t", "Yes, don't update it", "Yes, never mind",
      "Please, do not update my data analyst post: 5 openings",
      "Please, update my data analyst post: 5 openings? I'm just asking.",
    ]) {
      await say(command);
      expect(w.to("mgr").at(-1)?.body).toContain("3 openings");
      await say(refusal);
      expect(w.to("mgr").at(-1)?.body).toBe(POSTING_COPY.dropped);
      await say("yes");
      expect(saved).toHaveLength(1);
    }
    await say("Please, update my data analyst post: not four openings, 3 openings, but don't change the pay");
    expect(w.to("mgr").at(-1)?.body).toContain("3 openings");
    expect(saved).toHaveLength(1);
    await say("yes");
    expect(saved).toHaveLength(2);
    expect(saved[1]).toMatchObject({ id: saved[0]!.id, openings: 3, payMin: 90, payMax: 120 });
  });
});
