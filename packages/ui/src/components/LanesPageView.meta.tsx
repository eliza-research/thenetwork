import { clearAllMocks, expect, userEvent, within } from "storybook/test";
import { initial, type LanesPage } from "../../../core/src/generated/lanesPage.ts";
import { signInStart, type StepSignIn } from "../../../core/src/generated/oneStepPage.ts";
import type { ComponentMeta } from "../lib/meta.ts";
import { MINOR_LANE_NOTE } from "./LanePicker.tsx";
import type { LanesPageViewProps } from "./LanesPageView.tsx";

const otp: StepSignIn = { ...signInStart, auth: "SignInOtp" };
const page = (fields: Partial<LanesPage>): LanesPage => ({ ...initial, signIn: otp, ...fields });

export const meta: ComponentMeta<LanesPageViewProps> = {
  args: {
    app: "Peon",
    page: page({ screen: "LanesEdit" }),
    siteKey: "",
    selectedDomains: ["business"],
    availableDomains: ["dating", "friendship", "business"],
    phone: "",
    code: "",
    phoneShown: "(•••) •••-0123",
    retryMinutes: undefined,
    checkRound: 0,
  },
  examples: {
    Loading: { page: page({ screen: "LanesLoading", signIn: signInStart }) },
    "Sign in": { page: page({ screen: "LanesSignIn" }) },
    "Minor (13-17)": { app: "Peon", selectedDomains: ["friendship"], availableDomains: ["friendship"] },
    Saving: { page: page({ screen: "LanesEdit", pending: "LanesSaving" }), selectedDomains: ["business", "friendship"] },
    Saved: { page: page({ screen: "LanesEdit", saved: true }), selectedDomains: ["business", "friendship"] },
    "Blocked lane": { page: page({ screen: "LanesEdit", error: "LanesBlocked" }), selectedDomains: ["friendship"], availableDomains: ["friendship"] },
    "Not a member": { page: page({ screen: "LanesNotMember" }) },
    Held: { page: page({ screen: "LanesHeld" }) },
  },
  play: {
    Default: async ({ args, canvasElement }: { args: LanesPageViewProps; canvasElement: HTMLElement }) => {
      clearAllMocks();
      const canvas = within(canvasElement);
      await expect(canvas.getByRole("heading", { level: 1, name: "Your Network lanes" })).toBeTruthy();
      const friends = canvasElement.querySelector<HTMLInputElement>('[data-lane-checkbox="friendship"]')!;
      await userEvent.click(friends);
      await expect(args.onSelectedDomainsChange).toHaveBeenCalledWith(["business", "friendship"]);
      await userEvent.click(canvas.getByRole("button", { name: "Save" }));
      await expect(args.onSubmitLanes).toHaveBeenCalled();
    },
    "Minor (13-17)": async ({ canvasElement }: { canvasElement: HTMLElement }) => {
      const work = canvasElement.querySelector<HTMLInputElement>('[data-lane-checkbox="business"]')!;
      const dating = canvasElement.querySelector<HTMLInputElement>('[data-lane-checkbox="dating"]')!;
      const friends = canvasElement.querySelector<HTMLInputElement>('[data-lane-checkbox="friendship"]')!;
      await expect(work.disabled).toBe(true);
      await expect(dating.disabled).toBe(true);
      await expect(friends.disabled).toBe(false);
      await expect(friends.checked).toBe(true);
      await expect(within(canvasElement).getByText(MINOR_LANE_NOTE)).toBeTruthy();
      await expect(canvasElement.querySelector("[data-work-modes]")).toBeNull();
      await expect(canvasElement.querySelector("[data-exchange-toggle]")).toBeNull();
      await expect(canvasElement.querySelector('[data-tag-chip="interest:startups"]')).toBeNull();
      await expect(canvasElement.querySelector('[data-tag-chip="interest:hiking"]')).toBeTruthy();
    },
    Saved: ({ canvasElement }: { canvasElement: HTMLElement }) =>
      expect(within(canvasElement).getByRole("status").textContent).toBe("Saved."),
    "Blocked lane": ({ canvasElement }: { canvasElement: HTMLElement }) =>
      expect(within(canvasElement).getByRole("alert").textContent).toBe("Some lanes are not available for this account."),
    Saving: async ({ args, canvasElement }: { args: LanesPageViewProps; canvasElement: HTMLElement }) => {
      clearAllMocks();
      const button = within(canvasElement).getByRole("button", { name: "Saving…" });
      await userEvent.click(button);
      await expect(args.onSubmitLanes).not.toHaveBeenCalled();
      await expect(button.getAttribute("aria-disabled")).toBe("true");
    },
    "Not a member": ({ canvasElement }: { canvasElement: HTMLElement }) =>
      expect(within(canvasElement).getByRole("heading", { level: 1, name: "You haven't joined yet." })).toBeTruthy(),
    Held: ({ canvasElement }: { canvasElement: HTMLElement }) =>
      expect(within(canvasElement).getByRole("heading", { level: 1, name: "We need to check this number" })).toBeTruthy(),
  },
};
