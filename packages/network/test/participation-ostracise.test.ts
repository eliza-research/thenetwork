import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand ostracise suggestions", () => {
  test("ostracise reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ostracise dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("ostracise work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("ostracise without a category opens nothing", () => {
    expect(participationCommand("ostracise my photos")).toBeUndefined();
    expect(participationCommand("ostracise sam")).toBeUndefined();
  });
});
