import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";
import { calendarInviteRequest } from "../service/calendar-invite.ts";

describe("participationCommand removing phrases", () => {
  test("each phrase reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unattach off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unattach off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("uncover off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("uncover off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("uncrown off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("uncrown off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unthrone off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unthrone off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("unseat off dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unseat off work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("a removing phrase without a category opens nothing", () => {
    expect(participationCommand("unattach off my photos")).toBeUndefined();
    expect(participationCommand("uncover off my photos")).toBeUndefined();
    expect(participationCommand("uncrown off my photos")).toBeUndefined();
    expect(participationCommand("unthrone off my photos")).toBeUndefined();
    expect(participationCommand("unseat off my photos")).toBeUndefined();
  });
});

describe("calendarInviteRequest movement asks", () => {
  test("each ask gets the invite like send me", () => {
    expect(calendarInviteRequest("send me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("vogue me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("vogue me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("dab me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("dab me the calendar invite for my meeting")).toEqual({});
    expect(calendarInviteRequest("floss me a calendar invite")).toEqual({});
    expect(calendarInviteRequest("floss me the calendar invite for my meeting")).toEqual({});
  });

  test("asking for something else is not an invite ask", () => {
    expect(calendarInviteRequest("vogue me a text")).toBeUndefined();
    expect(calendarInviteRequest("vogue me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("dab me a text")).toBeUndefined();
    expect(calendarInviteRequest("dab me a calendar event")).toBeUndefined();
    expect(calendarInviteRequest("floss me a text")).toBeUndefined();
    expect(calendarInviteRequest("floss me a calendar event")).toBeUndefined();
  });
});
