import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand dial back suggestions", () => {
  test("dial back reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dial back dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("dial back work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("dial back without a category opens nothing", () => {
    expect(participationCommand("dial back my photos")).toBeUndefined();
    expect(participationCommand("dial back sam")).toBeUndefined();
  });
});
