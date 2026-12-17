import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cast off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("cast off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("throw off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("throw off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("shake off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shake off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("shrug off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("shrug off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("ward off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ward off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("cast off my photos")).toBeUndefined();
    expect(participationCommand("throw off my photos")).toBeUndefined();
    expect(participationCommand("shake off my photos")).toBeUndefined();
    expect(participationCommand("shrug off my photos")).toBeUndefined();
    expect(participationCommand("ward off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dart me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dart me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("limp me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("limp me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("hobble me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hobble me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("dart me a text")).toBeUndefined();
    expect(calendarInviteRequest("dart me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("limp me a text")).toBeUndefined();
    expect(calendarInviteRequest("limp me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("hobble me a text")).toBeUndefined();
    expect(calendarInviteRequest("hobble me a calendar event")).toBeUndefined();
  });
});
