import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("comb off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("comb off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("scratch off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("scratch off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("chip off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("chip off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("flake off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("flake off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("sponge off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("sponge off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("comb off my photos")).toBeUndefined();
    expect(participationCommand("scratch off my photos")).toBeUndefined();
    expect(participationCommand("chip off my photos")).toBeUndefined();
    expect(participationCommand("flake off my photos")).toBeUndefined();
    expect(participationCommand("sponge off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("prowl me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("prowl me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("slink me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("slink me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("skulk me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("skulk me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("prowl me a text")).toBeUndefined();
    expect(calendarInviteRequest("prowl me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("slink me a text")).toBeUndefined();
    expect(calendarInviteRequest("slink me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("skulk me a text")).toBeUndefined();
    expect(calendarInviteRequest("skulk me a calendar event")).toBeUndefined();
  });
});
