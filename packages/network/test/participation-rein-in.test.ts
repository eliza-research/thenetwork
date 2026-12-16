import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand rein in suggestions", () => {
  test("rein in reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("rein in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("rein in work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("rein in without a category opens nothing", () => {
    expect(participationCommand("rein in my photos")).toBeUndefined();
    expect(participationCommand("rein in sam")).toBeUndefined();
  });
});
