import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shave off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shave off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("trim off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("trim off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("snip off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("snip off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("shear off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shear off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("pare off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("pare off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("shave off my photos")).toBeUndefined();
    expect(participationCommand("trim off my photos")).toBeUndefined();
    expect(participationCommand("snip off my photos")).toBeUndefined();
    expect(participationCommand("shear off my photos")).toBeUndefined();
    expect(participationCommand("pare off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("wander me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("wander me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("stroll me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("stroll me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("roam me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("roam me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("wander me a text")).toBeUndefined();
    expect(calendarInviteRequest("wander me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("stroll me a text")).toBeUndefined();
    expect(calendarInviteRequest("stroll me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("roam me a text")).toBeUndefined();
    expect(calendarInviteRequest("roam me a calendar event")).toBeUndefined();
  });
});
