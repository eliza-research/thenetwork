import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unfold off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unfold off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unwrap off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unwrap off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unlock off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unlock off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unseal off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unseal off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unroll off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unroll off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("unfold off my photos")).toBeUndefined();
    expect(participationCommand("unwrap off my photos")).toBeUndefined();
    expect(participationCommand("unlock off my photos")).toBeUndefined();
    expect(participationCommand("unseal off my photos")).toBeUndefined();
    expect(participationCommand("unroll off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("vault me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("vault me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("hurdle me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("hurdle me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("spring me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("spring me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("vault me a text")).toBeUndefined();
    expect(calendarInviteRequest("vault me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("hurdle me a text")).toBeUndefined();
    expect(calendarInviteRequest("hurdle me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("spring me a text")).toBeUndefined();
    expect(calendarInviteRequest("spring me a calendar event")).toBeUndefined();
  });
});
