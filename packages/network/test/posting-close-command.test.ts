import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { businessSeats } from "@thenetwork/engine";
import { POSTING_COPY, isPostingCommand, parsePosting, postingFacts, postingFromDraft, readPostingText, type JobPosting } from "../src/jobs.ts";
import { Mini } from "./mini.ts";

const stored: JobPosting = {
  id: "job-1", managerId: "mgr", title: "data analyst", family: "data_analyst",
  openings: 2, payMin: 90, payMax: 120, mode: "hybrid", area: "brooklyn",
  must: [{ skill: "sql", level: 2 }], nice: [], status: "active", createdAt: 1, updatedAt: 1,
};
const ctx = {
  postings: [{ id: "job-1", seat: "seat-1", title: "data analyst", active: true, openings: 2 }],
  newId: "job-new",
  storedPosting: (id: string) => (id === "job-1" ? stored : undefined),
};

describe("posting close command", () => {
  test("a close text with a polite wrapper still reads back the close for a yes", () => {
    for (const text of [
      "Close my data analyst post",
      "close my data analyst post please",
      "please close my data analyst post",
      "take down my data analyst post please",
      "close my data analyst post thank you",
      "Cancel my data analyst post",
      "delete my data analyst post please",
      "please delete my data analyst post",
    ]) {
      const step = readPostingText(text, ctx);
      expect(step?.text, text).toBe(POSTING_COPY.readBackClose("data analyst"));
      expect(step?.ready, text).toBe(true);
      expect(step?.draft, text).toMatchObject({ close: true, id: "job-1" });
    }
    for (const question of ["delete my data analyst post?", "cancel my data analyst post?", "please close my data analyst post?"]) {
      expect(readPostingText(question, ctx), question).toBeUndefined();
    }
  });

  test("a filled text reads back the close with the filled reason", () => {
    for (const text of [
      "we filled the data analyst role",
      "we filled it",
      "I filled the data analyst role",
      "I filled it",
      "filled my data analyst role please",
      "Filled the data analyst role",
      "I hired someone for the data analyst role",
      "we hired for the data analyst role",
    ]) {
      const step = readPostingText(text, ctx);
      expect(step?.text, text).toBe(POSTING_COPY.readBackClose("data analyst"));
      expect(step?.ready, text).toBe(true);
      expect(step?.draft, text).toMatchObject({ close: true, closeReason: "filled", id: "job-1" });
    }
  });

  test("an unnamed filled text reads back the close for the only open posting", () => {
    for (const text of [
      "filled my job posting",
      "filled my job",
      "filled my posting",
      "filled our role",
      "filled the post",
      "filled my role",
    ]) {
      const step = readPostingText(text, ctx);
      expect(step?.text, text).toBe(POSTING_COPY.readBackClose("data analyst"));
      expect(step?.ready, text).toBe(true);
      expect(step?.draft, text).toMatchObject({ close: true, closeReason: "filled", id: "job-1" });
    }
  });

  test("an unnamed filled text with a polite tail reads back the close for the only open posting", () => {
    for (const text of [
      "filled my job posting please",
      "filled my role thank you",
      "filled my job posting, thanks!",
      "filled my job please",
      "filled my posting thank you",
    ]) {
      const step = readPostingText(text, ctx);
      expect(step?.text, text).toBe(POSTING_COPY.readBackClose("data analyst"));
      expect(step?.ready, text).toBe(true);
      expect(step?.draft, text).toMatchObject({ close: true, closeReason: "filled", id: "job-1" });
    }
  });

  test("an unnamed filled text asks which post when several are open", () => {
    const two = {
      ...ctx,
      postings: [
        ...ctx.postings,
        { id: "job-2", seat: "seat-2", title: "product manager", active: true, openings: 1 },
      ],
    };
    for (const text of ["filled my job posting", "filled my job posting please", "filled it", "I filled it"]) {
      const step = readPostingText(text, two);
      expect(step?.text, text).toBe(POSTING_COPY.whichToClose(["data analyst", "product manager"]));
      expect(step?.ready, text).toBe(false);
      expect(step?.draft, text).toMatchObject({ close: true, closeReason: "filled" });
    }
  });

  test("an ordinary filled text that names no active posting does not start a close", () => {
    for (const text of [
      "Hired for the summer, can't do more",
      "filled my calendar this week",
      "Filled my tank, heading over now",
      "I hired someone for my kitchen remodel",
      "filled the form",
      "I filled the other role",
      "Filled the data analyst role?",
      "I filled the data analyst role, but keep it open",
      "I hired for the data analyst role last year",
    ]) {
      expect(readPostingText(text, ctx), text).toBeUndefined();
    }
  });

  test("a filled text from a member with no job post gets no posting reply", () => {
    const noPost = { ...ctx, postings: [] };
    for (const text of [
      "filled it",
      "filled my job posting",
      "I filled the data analyst role",
      "filled my calendar this week",
      "Hired for the summer, can't do more",
    ]) {
      expect(readPostingText(text, noPost), text).toBeUndefined();
    }
  });

  test("a negation or a question about filling does not start a close", () => {
    for (const text of [
      "we haven't filled the data analyst role",
      "I didn't fill the data analyst role",
      "did we fill the data analyst role?",
      "have we filled it?",
    ]) {
      expect(readPostingText(text, ctx), text).toBeUndefined();
    }
  });

  test("a solo manager closes a filled posting through postingTurn while ordinary filled texts stay unhandled", async () => {
    const saved: JobPosting[] = [];
    const baseMembers = [{ id: "mgr", name: "Morgan Lee", age: 30, area: "Greenpoint", interests: ["climbing"], skills: ["sql"] }];
    let w: Mini;
    const syncSeats = (p: JobPosting) => {
      saved.push(p);
      const facts = postingFacts(p);
      const seatId = `job:${p.id}`;
      w.members.splice(0, w.members.length, ...w.members.filter(m => m.id !== seatId));
      w.intents.splice(0, w.intents.length, ...w.intents.filter(i => i.id !== p.id));
      w.facets.splice(0, w.facets.length, ...w.facets.filter(f => f.memberId !== seatId && !f.tags.includes(`peon:posting:${p.id}`)));
      w.intents.push(facts.intent);
      w.facets.push(...facts.facets);
      const projected = businessSeats({ members: [...w.members], facets: [...w.facets], intents: [...w.intents], presence: [...w.presence], edges: [...w.edges] });
      w.members.splice(0, w.members.length, ...projected.members);
      w.facets.splice(0, w.facets.length, ...projected.facets);
      w.intents.splice(0, w.intents.length, ...projected.intents);
    };
    w = new Mini(baseMembers, { plans: false, hooks: { postings: true }, onPosting: syncSeats });
    await w.onboard("mgr");
    await w.say("mgr", "We're hiring a data analyst, level 2, $90k-$120k, remote");
    await w.say("mgr", "yes");
    expect(saved.at(-1)).toMatchObject({ title: "data analyst", status: "active" });

    const beforeOrdinary = w.log("posting_read_back").length;
    await w.say("mgr", "filled my calendar this week");
    expect(w.log("posting_read_back")).toHaveLength(beforeOrdinary);

    for (const refusal of ["Yes, please don’t", "Yes, don't close it yet", "Yes, keep it open", "Yes, never mind"]) {
      await w.say("mgr", "Close my data analyst post");
      expect(w.to("mgr").at(-1)?.body).toBe(POSTING_COPY.readBackClose("data analyst"));
      await w.say("mgr", refusal);
      expect(w.to("mgr").at(-1)?.body, refusal).toBe(POSTING_COPY.dropped);
      await w.say("mgr", "yes");
      expect(saved, refusal).toMatchObject([{ status: "active" }]);
    }
    const deadline = saved[0]!.createdAt + 90 * DAY;
    const listed = () => w.net.standingView("mgr").entries.filter(e => e.kind === "posting");
    w.clock.set(deadline - 1);
    expect(listed()).toMatchObject([{ status: "open", endsAt: deadline }]);
    w.clock.set(deadline);
    expect(listed()).toEqual([]);
    expect(saved).toHaveLength(1);
    expect(saved[0]!.status).toBe("active");

    await w.say("mgr", "I filled the data analyst role");
    expect(w.to("mgr").at(-1)?.body).toBe(POSTING_COPY.readBackClose("data analyst"));
    await w.say("mgr", "yes");
    expect(w.to("mgr").at(-1)?.body).toBe(POSTING_COPY.closed("data analyst"));
    expect(saved.at(-1)).toMatchObject({ title: "data analyst", status: "closed", closedReason: "filled" });
  });

  test("a refusal or a question about closing does not start a close", () => {
    for (const text of [
      "don't close my data analyst post",
      "please don't close my data analyst post",
      "close my data analyst post please don't",
      "close my data analyst post, please don't",
      "please close my data analyst post, don't",
      "close my data analyst post. please don't",
      "close my data analyst post; please don't do that",
      "close my data analyst post, please don’t!  ",
      "close my data analyst post, dont",
      "close my data analyst post. nevermind",
      "close my data analyst post, don't close it yet",
      "we filled the data analyst role, please don't",
      "can you close my data analyst post?",
    ]) {
      expect(isPostingCommand(text), text).toBe(false);
      expect(readPostingText(text, ctx), text).toBeUndefined();
    }
  });
  test("a posting needs a stated level before it can supply a seniority fact", () => {
    const draft = { ...parsePosting("We're hiring a data analyst, 2 openings, $90k-$120k, hybrid in Brooklyn, must have SQL"), id: "job-2" };
    expect(postingFromDraft(draft, "mgr", 2)).toBeUndefined();
    const posting = postingFromDraft({ ...draft, seniority: 2 }, "mgr", 2);
    expect(posting?.seniority).toBe(2);
    const tags = postingFacts(posting!).facets.flatMap(f => f.tags);
    expect(tags.some(t => t.includes("seniority"))).toBe(true);
  });
});
