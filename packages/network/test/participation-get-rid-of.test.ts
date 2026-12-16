import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand get rid of suggestions", () => {
  test("get rid of reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("get rid of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("get rid of work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("get rid of without a category opens nothing", () => {
    expect(participationCommand("get rid of my photos")).toBeUndefined();
    expect(participationCommand("get rid of sam")).toBeUndefined();
  });
});
