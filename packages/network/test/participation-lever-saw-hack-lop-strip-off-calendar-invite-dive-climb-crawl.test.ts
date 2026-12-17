import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("lever off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("lever off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("saw off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("saw off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("hack off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hack off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("lop off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("lop off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("strip off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("strip off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("lever off my photos")).toBeUndefined();
    expect(participationCommand("saw off my photos")).toBeUndefined();
    expect(participationCommand("hack off my photos")).toBeUndefined();
    expect(participationCommand("lop off my photos")).toBeUndefined();
    expect(participationCommand("strip off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dive me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dive me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("climb me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("climb me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("crawl me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("crawl me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("dive me a text")).toBeUndefined();
    expect(calendarInviteRequest("dive me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("climb me a text")).toBeUndefined();
    expect(calendarInviteRequest("climb me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("crawl me a text")).toBeUndefined();
    expect(calendarInviteRequest("crawl me a calendar event")).toBeUndefined();
  });
});
