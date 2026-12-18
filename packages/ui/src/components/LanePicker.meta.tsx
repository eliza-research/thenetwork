import { clearAllMocks, expect, fn, userEvent, within } from "storybook/test";
import type { ComponentMeta } from "../lib/meta.ts";
import { type LanePickerProps, MINOR_LANE_NOTE } from "./LanePicker.tsx";

export const meta: ComponentMeta<LanePickerProps> = {
  args: {
    app: "Career",
    selected: ["career"],
    onChange: fn(),
  },
  examples: {
    "Love default": { app: "Love", selected: ["love"] },
    "Friendship default": { app: "Friendship", selected: ["friendship"] },
    "Network default": { app: "Ntwrk", selected: ["friendship", "love", "career"] },
    "Minor (13-17)": { app: "Career", selected: ["friendship"], minorOnly: true },
    "OpenAI restricted surface": { app: "Career", selected: ["career"], availableLanes: ["friendship", "career"] },
    Loading: { app: "Career", selected: ["career"], loading: true },
  },
  play: {
    Default: async ({ args, canvasElement }: { args: LanePickerProps; canvasElement: HTMLElement }) => {
      clearAllMocks();
      const canvas = within(canvasElement);
      const boxes = canvas.getAllByRole<HTMLInputElement>("checkbox");
      await expect(boxes.map((box) => box.value)).toEqual(["career", "friendship", "love"]);
      await expect(boxes[0].checked).toBe(true);
      await expect(boxes[1].checked).toBe(false);
      await expect(boxes[2].checked).toBe(false);
      await userEvent.click(boxes[1]);
      await expect(args.onChange).toHaveBeenCalledWith(["career", "friendship"]);
    },
    "Minor (13-17)": async ({ canvasElement }: { canvasElement: HTMLElement }) => {
      const canvas = within(canvasElement);
      const work = canvasElement.querySelector<HTMLInputElement>('[data-lane-checkbox="career"]')!;
      const love = canvasElement.querySelector<HTMLInputElement>('[data-lane-checkbox="love"]')!;
      const friendship = canvasElement.querySelector<HTMLInputElement>('[data-lane-checkbox="friendship"]')!;
      await expect(work.disabled).toBe(true);
      await expect(work.checked).toBe(false);
      await expect(love.disabled).toBe(true);
      await expect(love.checked).toBe(false);
      await expect(friendship.disabled).toBe(false);
      await expect(friendship.checked).toBe(true);
      await expect(canvas.getByText(MINOR_LANE_NOTE)).toBeTruthy();
    },
    "OpenAI restricted surface": async ({ canvasElement }: { canvasElement: HTMLElement }) => {
      await expect(canvasElement.querySelector('[data-lane-checkbox="love"]')).toBeNull();
      await expect(canvasElement.querySelector('[data-lane-checkbox="career"]')).toBeTruthy();
      await expect(canvasElement.querySelector('[data-lane-checkbox="friendship"]')).toBeTruthy();
    },
    Loading: async ({ args, canvasElement }: { args: LanePickerProps; canvasElement: HTMLElement }) => {
      clearAllMocks();
      const friendship = canvasElement.querySelector<HTMLInputElement>('[data-lane-checkbox="friendship"]')!;
      await userEvent.click(friendship);
      await expect(args.onChange).not.toHaveBeenCalled();
      await expect(friendship.getAttribute("aria-disabled")).toBe("true");
    },
  },
};
