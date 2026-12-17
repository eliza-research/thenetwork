import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("untwist off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("untwist off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("uncoil off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("uncoil off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unbind off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unbind off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unlatch off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unlatch off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unclasp off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unclasp off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("untwist off my photos")).toBeUndefined();
    expect(participationCommand("uncoil off my photos")).toBeUndefined();
    expect(participationCommand("unbind off my photos")).toBeUndefined();
    expect(participationCommand("unlatch off my photos")).toBeUndefined();
    expect(participationCommand("unclasp off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("somersault me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("somersault me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("cartwheel me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("cartwheel me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("backflip me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("backflip me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("somersault me a text")).toBeUndefined();
    expect(calendarInviteRequest("somersault me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("cartwheel me a text")).toBeUndefined();
    expect(calendarInviteRequest("cartwheel me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("backflip me a text")).toBeUndefined();
    expect(calendarInviteRequest("backflip me a calendar event")).toBeUndefined();
  });
});
