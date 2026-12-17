import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("untangle off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("untangle off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unshutter off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unshutter off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unbar off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unbar off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("uncage off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("uncage off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unmask off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unmask off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("untangle off my photos")).toBeUndefined();
    expect(participationCommand("unshutter off my photos")).toBeUndefined();
    expect(participationCommand("unbar off my photos")).toBeUndefined();
    expect(participationCommand("uncage off my photos")).toBeUndefined();
    expect(participationCommand("unmask off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("swirl me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("swirl me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("pivot me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pivot me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("skate me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("skate me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("swirl me a text")).toBeUndefined();
    expect(calendarInviteRequest("swirl me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("pivot me a text")).toBeUndefined();
    expect(calendarInviteRequest("pivot me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("skate me a text")).toBeUndefined();
    expect(calendarInviteRequest("skate me a calendar event")).toBeUndefined();
  });
});
