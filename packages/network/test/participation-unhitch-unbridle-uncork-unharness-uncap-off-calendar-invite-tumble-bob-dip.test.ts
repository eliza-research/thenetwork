import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unhitch off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unhitch off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unbridle off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unbridle off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("uncork off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("uncork off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unharness off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unharness off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("uncap off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("uncap off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("unhitch off my photos")).toBeUndefined();
    expect(participationCommand("unbridle off my photos")).toBeUndefined();
    expect(participationCommand("uncork off my photos")).toBeUndefined();
    expect(participationCommand("unharness off my photos")).toBeUndefined();
    expect(participationCommand("uncap off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("tumble me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("tumble me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("bob me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("bob me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("dip me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dip me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("tumble me a text")).toBeUndefined();
    expect(calendarInviteRequest("tumble me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("bob me a text")).toBeUndefined();
    expect(calendarInviteRequest("bob me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("dip me a text")).toBeUndefined();
    expect(calendarInviteRequest("dip me a calendar event")).toBeUndefined();
  });
});
