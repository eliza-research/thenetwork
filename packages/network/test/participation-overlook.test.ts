import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand overlook suggestions", () => {
  test("overlook reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("overlook dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("overlook work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("overlook without a category opens nothing", () => {
    expect(participationCommand("overlook my photos")).toBeUndefined();
    expect(participationCommand("overlook sam")).toBeUndefined();
  });
});
