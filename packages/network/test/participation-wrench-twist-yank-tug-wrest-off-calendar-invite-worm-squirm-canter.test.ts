import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wrench off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wrench off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("twist off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("twist off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("yank off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("yank off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("tug off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("tug off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("wrest off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wrest off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("wrench off my photos")).toBeUndefined();
    expect(participationCommand("twist off my photos")).toBeUndefined();
    expect(participationCommand("yank off my photos")).toBeUndefined();
    expect(participationCommand("tug off my photos")).toBeUndefined();
    expect(participationCommand("wrest off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("worm me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("worm me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("squirm me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("squirm me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("canter me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("canter me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("worm me a text")).toBeUndefined();
    expect(calendarInviteRequest("worm me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("squirm me a text")).toBeUndefined();
    expect(calendarInviteRequest("squirm me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("canter me a text")).toBeUndefined();
    expect(calendarInviteRequest("canter me a calendar event")).toBeUndefined();
  });
});
