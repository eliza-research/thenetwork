import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dab off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dab off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("polish off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("polish off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("dry off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dry off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("pat off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pat off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("toss off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("toss off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("dab off my photos")).toBeUndefined();
    expect(participationCommand("polish off my photos")).toBeUndefined();
    expect(participationCommand("dry off my photos")).toBeUndefined();
    expect(participationCommand("pat off my photos")).toBeUndefined();
    expect(participationCommand("toss off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("prance me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("prance me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("creep me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("creep me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("scamper me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("scamper me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("prance me a text")).toBeUndefined();
    expect(calendarInviteRequest("prance me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("creep me a text")).toBeUndefined();
    expect(calendarInviteRequest("creep me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("scamper me a text")).toBeUndefined();
    expect(calendarInviteRequest("scamper me a calendar event")).toBeUndefined();
  });
});
