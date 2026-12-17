import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("spray off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("spray off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("blast off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("blast off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("scare off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("scare off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("chase off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("chase off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("drive off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("drive off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("spray off my photos")).toBeUndefined();
    expect(participationCommand("blast off my photos")).toBeUndefined();
    expect(participationCommand("scare off my photos")).toBeUndefined();
    expect(participationCommand("chase off my photos")).toBeUndefined();
    expect(participationCommand("drive off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("scurry me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("scurry me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("toddle me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("toddle me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("waltz me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("waltz me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("scurry me a text")).toBeUndefined();
    expect(calendarInviteRequest("scurry me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("toddle me a text")).toBeUndefined();
    expect(calendarInviteRequest("toddle me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("waltz me a text")).toBeUndefined();
    expect(calendarInviteRequest("waltz me a calendar event")).toBeUndefined();
  });
});
