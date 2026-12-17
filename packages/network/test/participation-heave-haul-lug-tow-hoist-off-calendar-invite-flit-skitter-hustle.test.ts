import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("heave off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("heave off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("haul off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("haul off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("lug off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("lug off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("tow off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("tow off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("hoist off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("hoist off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("heave off my photos")).toBeUndefined();
    expect(participationCommand("haul off my photos")).toBeUndefined();
    expect(participationCommand("lug off my photos")).toBeUndefined();
    expect(participationCommand("tow off my photos")).toBeUndefined();
    expect(participationCommand("hoist off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("flit me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("flit me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("skitter me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("skitter me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("hustle me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hustle me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("flit me a text")).toBeUndefined();
    expect(calendarInviteRequest("flit me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("skitter me a text")).toBeUndefined();
    expect(calendarInviteRequest("skitter me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("hustle me a text")).toBeUndefined();
    expect(calendarInviteRequest("hustle me a calendar event")).toBeUndefined();
  });
});
