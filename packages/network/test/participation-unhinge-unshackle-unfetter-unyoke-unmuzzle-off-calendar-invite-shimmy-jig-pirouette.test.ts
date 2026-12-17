import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unhinge off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unhinge off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unshackle off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unshackle off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unfetter off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unfetter off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unyoke off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unyoke off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unmuzzle off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unmuzzle off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("unhinge off my photos")).toBeUndefined();
    expect(participationCommand("unshackle off my photos")).toBeUndefined();
    expect(participationCommand("unfetter off my photos")).toBeUndefined();
    expect(participationCommand("unyoke off my photos")).toBeUndefined();
    expect(participationCommand("unmuzzle off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("shimmy me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("shimmy me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("jig me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("jig me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("pirouette me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("pirouette me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("shimmy me a text")).toBeUndefined();
    expect(calendarInviteRequest("shimmy me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("jig me a text")).toBeUndefined();
    expect(calendarInviteRequest("jig me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("pirouette me a text")).toBeUndefined();
    expect(calendarInviteRequest("pirouette me a calendar event")).toBeUndefined();
  });
});
