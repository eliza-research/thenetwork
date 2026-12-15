import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand ostracize suggestions", () => {
  test("ostracize reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ostracize dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ostracize work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("ostracize without a category opens nothing", () => {
    expect(participationCommand("ostracize my photos")).toBeUndefined();
    expect(participationCommand("ostracize sam")).toBeUndefined();
  });
});
