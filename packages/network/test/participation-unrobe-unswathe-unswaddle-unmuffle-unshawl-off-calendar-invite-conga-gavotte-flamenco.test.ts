import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unrobe off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unrobe off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unswathe off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unswathe off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unswaddle off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unswaddle off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unmuffle off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unmuffle off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unshawl off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unshawl off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("unrobe off my photos")).toBeUndefined();
    expect(participationCommand("unswathe off my photos")).toBeUndefined();
    expect(participationCommand("unswaddle off my photos")).toBeUndefined();
    expect(participationCommand("unmuffle off my photos")).toBeUndefined();
    expect(participationCommand("unshawl off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("conga me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("conga me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("gavotte me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("gavotte me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("flamenco me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("flamenco me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("conga me a text")).toBeUndefined();
    expect(calendarInviteRequest("conga me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("gavotte me a text")).toBeUndefined();
    expect(calendarInviteRequest("gavotte me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("flamenco me a text")).toBeUndefined();
    expect(calendarInviteRequest("flamenco me a calendar event")).toBeUndefined();
  });
});
