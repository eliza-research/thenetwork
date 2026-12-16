import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand drop out of suggestions", () => {
  test("drop out of reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("drop out of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("drop out of work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("drop out of without a category opens nothing", () => {
    expect(participationCommand("drop out of my photos")).toBeUndefined();
    expect(participationCommand("drop out of sam")).toBeUndefined();
  });
});
