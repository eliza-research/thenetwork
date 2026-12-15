import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand quit suggestions", () => {
  test("quit reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("quit dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("quit work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("quit without a category opens nothing", () => {
    expect(participationCommand("quit my photos")).toBeUndefined();
    expect(participationCommand("quit sam")).toBeUndefined();
  });
});
