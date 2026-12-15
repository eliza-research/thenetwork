import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand unsubscribe suggestions", () => {
  test("unsubscribe reads like mute for two categories", () => {
    expect(participationCommand("mute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unsubscribe dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("unsubscribe work offers")).toEqual({ kind: "category", category: "professional", enable: false });
  });

  test("unsubscribe without a category opens nothing", () => {
    expect(participationCommand("unsubscribe my photos")).toBeUndefined();
    expect(participationCommand("unsubscribe sam")).toBeUndefined();
  });
});
