import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unweld off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unweld off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unsolder off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unsolder off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unsew off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unsew off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unknit off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unknit off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("uncrumple off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("uncrumple off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("unweld off my photos")).toBeUndefined();
    expect(participationCommand("unsolder off my photos")).toBeUndefined();
    expect(participationCommand("unsew off my photos")).toBeUndefined();
    expect(participationCommand("unknit off my photos")).toBeUndefined();
    expect(participationCommand("uncrumple off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fandango me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("fandango me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("bop me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("bop me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("jive me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("jive me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("fandango me a text")).toBeUndefined();
    expect(calendarInviteRequest("fandango me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("bop me a text")).toBeUndefined();
    expect(calendarInviteRequest("bop me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("jive me a text")).toBeUndefined();
    expect(calendarInviteRequest("jive me a calendar event")).toBeUndefined();
  });
});
