import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unchain off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unchain off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unplug off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unplug off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unsnap off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unsnap off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unstick off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unstick off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unzip off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unzip off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("unchain off my photos")).toBeUndefined();
    expect(participationCommand("unplug off my photos")).toBeUndefined();
    expect(participationCommand("unsnap off my photos")).toBeUndefined();
    expect(participationCommand("unstick off my photos")).toBeUndefined();
    expect(participationCommand("unzip off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hover me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hover me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("flutter me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("flutter me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("plunge me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("plunge me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("hover me a text")).toBeUndefined();
    expect(calendarInviteRequest("hover me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("flutter me a text")).toBeUndefined();
    expect(calendarInviteRequest("flutter me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("plunge me a text")).toBeUndefined();
    expect(calendarInviteRequest("plunge me a calendar event")).toBeUndefined();
  });
});
