import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand throttle suggestions", () => {
  test("throttle reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("throttle dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("throttle work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("throttle without a category opens nothing", () => {
    expect(participationCommand("throttle my photos")).toBeUndefined();
    expect(participationCommand("throttle sam")).toBeUndefined();
  });
});
