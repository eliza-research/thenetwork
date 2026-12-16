import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand oppose suggestions", () => {
  test("oppose reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("oppose dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("oppose work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("oppose without a category opens nothing", () => {
    expect(participationCommand("oppose my photos")).toBeUndefined();
    expect(participationCommand("oppose sam")).toBeUndefined();
  });
});
