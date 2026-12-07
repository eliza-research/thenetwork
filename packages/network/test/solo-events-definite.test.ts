import { describe, expect, test } from "vitest";
import { soloConciergeRequest } from "../service/solo-concierge.ts";

describe("definite-article solo events request", () => {
  test("reads the events like events and some events", () => {
    expect(soloConciergeRequest("show me the events")).toEqual({ period: "next seven days" });
    expect(soloConciergeRequest("show me the fun events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("show the events")).toEqual({ period: "next seven days" });
    expect(soloConciergeRequest("show the fun events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("find the events today")).toEqual({ period: "today" });
    expect(soloConciergeRequest("recommend the local events this weekend")).toEqual({ period: "this weekend" });
    expect(soloConciergeRequest("suggest the public events")).toEqual({ period: "next seven days" });
    expect(soloConciergeRequest("show me the things to do tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("i want the fun events tonight")).toEqual({ period: "tonight" });
    expect(soloConciergeRequest("looking for the local events")).toEqual({ period: "next seven days" });
  });

  test("keeps the named place and period", () => {
    expect(soloConciergeRequest("show me the events in Williamsburg")).toMatchObject({
      period: "next seven days",
      area: "Williamsburg",
      mentioned: true,
      placeText: "in Williamsburg",
    });
    expect(soloConciergeRequest("find the fun events near Williamsburg tonight")).toMatchObject({
      period: "tonight",
      area: "Williamsburg",
      mentioned: true,
    });
  });

  test("quoted, conditional and compound turns stay out", () => {
    for (const phrase of [
      '"show me the events"',
      "if show me the events",
      "don't show me the events",
      "show me the events but I'm 16",
      "show me the events in the morning",
      "show me the events with Ana",
    ]) {
      expect(soloConciergeRequest(phrase), phrase).toBeUndefined();
    }
  });
});
