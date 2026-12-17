import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("melt off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("melt off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("thaw off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("thaw off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("wipe off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("wipe off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("sweep off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("sweep off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("mop off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("mop off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("melt off my photos")).toBeUndefined();
    expect(participationCommand("thaw off my photos")).toBeUndefined();
    expect(participationCommand("wipe off my photos")).toBeUndefined();
    expect(participationCommand("sweep off my photos")).toBeUndefined();
    expect(participationCommand("mop off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("tiptoe me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("tiptoe me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("gallop me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("gallop me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("trot me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("trot me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("tiptoe me a text")).toBeUndefined();
    expect(calendarInviteRequest("tiptoe me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("gallop me a text")).toBeUndefined();
    expect(calendarInviteRequest("gallop me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("trot me a text")).toBeUndefined();
    expect(calendarInviteRequest("trot me a calendar event")).toBeUndefined();
  });
});
