import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unfasten off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unfasten off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unhook off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unhook off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unclip off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unclip off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("drag off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("drag off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unpin off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unpin off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("unfasten off my photos")).toBeUndefined();
    expect(participationCommand("unhook off my photos")).toBeUndefined();
    expect(participationCommand("unclip off my photos")).toBeUndefined();
    expect(participationCommand("drag off my photos")).toBeUndefined();
    expect(participationCommand("unpin off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("charge me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("charge me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("pedal me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pedal me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("motor me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("motor me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("charge me a text")).toBeUndefined();
    expect(calendarInviteRequest("charge me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("pedal me a text")).toBeUndefined();
    expect(calendarInviteRequest("pedal me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("motor me a text")).toBeUndefined();
    expect(calendarInviteRequest("motor me a calendar event")).toBeUndefined();
  });
});
