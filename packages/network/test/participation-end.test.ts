import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand end suggestions", () => {
  test("end reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("end dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("end work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("end without a category opens nothing", () => {
    expect(participationCommand("end my photos")).toBeUndefined();
    expect(participationCommand("end sam")).toBeUndefined();
  });
});
