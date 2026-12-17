import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("swab off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("swab off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("wax off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wax off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("soap off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("soap off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("hammer off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hammer off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("drill off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("drill off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("swab off my photos")).toBeUndefined();
    expect(participationCommand("wax off my photos")).toBeUndefined();
    expect(participationCommand("soap off my photos")).toBeUndefined();
    expect(participationCommand("hammer off my photos")).toBeUndefined();
    expect(participationCommand("drill off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lurk me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("lurk me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("pad me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pad me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("sidle me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("sidle me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("lurk me a text")).toBeUndefined();
    expect(calendarInviteRequest("lurk me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("pad me a text")).toBeUndefined();
    expect(calendarInviteRequest("pad me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("sidle me a text")).toBeUndefined();
    expect(calendarInviteRequest("sidle me a calendar event")).toBeUndefined();
  });
});
