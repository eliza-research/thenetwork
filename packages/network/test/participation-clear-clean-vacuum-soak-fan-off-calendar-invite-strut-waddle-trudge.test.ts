import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("clear off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("clear off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("clean off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("clean off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("vacuum off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("vacuum off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("soak off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("soak off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("fan off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("fan off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("clear off my photos")).toBeUndefined();
    expect(participationCommand("clean off my photos")).toBeUndefined();
    expect(participationCommand("vacuum off my photos")).toBeUndefined();
    expect(participationCommand("soak off my photos")).toBeUndefined();
    expect(participationCommand("fan off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("strut me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("strut me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("waddle me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("waddle me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("trudge me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("trudge me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("strut me a text")).toBeUndefined();
    expect(calendarInviteRequest("strut me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("waddle me a text")).toBeUndefined();
    expect(calendarInviteRequest("waddle me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("trudge me a text")).toBeUndefined();
    expect(calendarInviteRequest("trudge me a calendar event")).toBeUndefined();
  });
});
