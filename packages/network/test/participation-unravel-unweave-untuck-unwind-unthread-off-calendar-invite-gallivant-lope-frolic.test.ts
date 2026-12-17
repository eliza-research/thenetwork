import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unravel off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unravel off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unweave off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unweave off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("untuck off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("untuck off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unwind off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unwind off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unthread off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unthread off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("unravel off my photos")).toBeUndefined();
    expect(participationCommand("unweave off my photos")).toBeUndefined();
    expect(participationCommand("untuck off my photos")).toBeUndefined();
    expect(participationCommand("unwind off my photos")).toBeUndefined();
    expect(participationCommand("unthread off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("gallivant me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("gallivant me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("lope me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lope me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("frolic me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("frolic me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("gallivant me a text")).toBeUndefined();
    expect(calendarInviteRequest("gallivant me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("lope me a text")).toBeUndefined();
    expect(calendarInviteRequest("lope me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("frolic me a text")).toBeUndefined();
    expect(calendarInviteRequest("frolic me a calendar event")).toBeUndefined();
  });
});
