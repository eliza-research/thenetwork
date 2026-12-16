import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dislike suggestions", () => {
  test("dislike reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dislike dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dislike work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("dislike without a category opens nothing", () => {
    expect(participationCommand("dislike my photos")).toBeUndefined();
    expect(participationCommand("dislike sam")).toBeUndefined();
  });
});
