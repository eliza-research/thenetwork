import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("chisel off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("chisel off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("plane off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("plane off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("shine off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shine off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("drain off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("drain off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("pour off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pour off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("chisel off my photos")).toBeUndefined();
    expect(participationCommand("plane off my photos")).toBeUndefined();
    expect(participationCommand("shine off my photos")).toBeUndefined();
    expect(participationCommand("drain off my photos")).toBeUndefined();
    expect(participationCommand("pour off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("potter me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("potter me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("ramble me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("ramble me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("meander me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("meander me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("potter me a text")).toBeUndefined();
    expect(calendarInviteRequest("potter me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("ramble me a text")).toBeUndefined();
    expect(calendarInviteRequest("ramble me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("meander me a text")).toBeUndefined();
    expect(calendarInviteRequest("meander me a calendar event")).toBeUndefined();
  });
});
