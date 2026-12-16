import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand chuck suggestions", () => {
  test("chuck reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("chuck dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("chuck work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("chuck without a category opens nothing", () => {
    expect(participationCommand("chuck my photos")).toBeUndefined();
    expect(participationCommand("chuck sam")).toBeUndefined();
  });
});
