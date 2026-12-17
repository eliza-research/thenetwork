import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unhood off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unhood off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unmanacle off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unmanacle off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unhandcuff off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unhandcuff off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unstopper off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unstopper off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unbung off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unbung off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("unhood off my photos")).toBeUndefined();
    expect(participationCommand("unmanacle off my photos")).toBeUndefined();
    expect(participationCommand("unhandcuff off my photos")).toBeUndefined();
    expect(participationCommand("unstopper off my photos")).toBeUndefined();
    expect(participationCommand("unbung off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("headbang me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("headbang me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("breakdance me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("breakdance me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("minuet me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("minuet me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("headbang me a text")).toBeUndefined();
    expect(calendarInviteRequest("headbang me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("breakdance me a text")).toBeUndefined();
    expect(calendarInviteRequest("breakdance me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("minuet me a text")).toBeUndefined();
    expect(calendarInviteRequest("minuet me a calendar event")).toBeUndefined();
  });
});
