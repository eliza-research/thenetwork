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
    workModes: {
      jobsSeeking: true,
      jobsOffering: false,
      gigsSeeking: false,
      gigsOffering: false,
      cofounderOpen: false,
    },
    exchangeEnabled: false,
    selectedTags: ["interest:bouldering", "skill:gtm_operator"],
    phone: "",
    code: "",
    phoneShown: "(•••) •••-0123",
    retryMinutes: undefined,
    checkRound: 0,
  },
  examples: {
    Loading: { page: page({ screen: "LanesLoading", signIn: signInStart }) },
    "Sign in": { page: page({ screen: "LanesSignIn" }) },
    "Minor (13-17)": {
      app: "Peon",
      selectedDomains: ["friendship"],
      availableDomains: ["friendship"],
      selectedTags: ["interest:bouldering", "skill:gtm_operator"],
    },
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

      const hiring = canvasElement.querySelector<HTMLInputElement>('[data-work-mode="hiring"]')!;
      const gigsPosting = canvasElement.querySelector<HTMLInputElement>('[data-work-mode="gigs-posting"]')!;
      const gigsTaking = canvasElement.querySelector<HTMLInputElement>('[data-work-mode="gigs-taking"]')!;
      await expect(hiring).toBeTruthy();
      await expect(gigsPosting).toBeTruthy();
      await expect(gigsTaking).toBeTruthy();
      await userEvent.click(hiring);
      await expect(args.onWorkModesChange).toHaveBeenCalledWith({
        jobsSeeking: true,
        jobsOffering: true,
        gigsSeeking: false,
        gigsOffering: false,
        cofounderOpen: false,
      });

      const exchange = canvasElement.querySelector<HTMLInputElement>("[data-exchange-toggle]")!;
      await userEvent.click(exchange);
      await expect(args.onExchangeEnabledChange).toHaveBeenCalledWith(true);

      const removeBouldering = canvasElement.querySelector<HTMLButtonElement>('[data-saved-tag="interest:bouldering"]')!;
      await userEvent.click(removeBouldering);
      await expect(args.onSelectedTagsChange).toHaveBeenCalledWith(["skill:gtm_operator"]);

      const addHiking = canvasElement.querySelector<HTMLButtonElement>('[data-tag-chip="interest:hiking"]')!;
      await userEvent.click(addHiking);
      await expect(args.onSelectedTagsChange).toHaveBeenCalledWith([
        "interest:bouldering",
        "skill:gtm_operator",
        "interest:hiking",
      ]);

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
      await expect(canvasElement.querySelector('[data-saved-tag="skill:gtm_operator"]')).toBeNull();
      await expect(canvasElement.querySelector('[data-saved-tag="interest:bouldering"]')).toBeTruthy();
      await expect(canvasElement.querySelector('[data-tag-chip="interest:startups"]')).toBeNull();
      await expect(canvasElement.querySelector('[data-tag-chip="skill:fundraising"]')).toBeNull();
      await expect(canvasElement.querySelector('[data-tag-chip="interest:hiking"]')).toBeTruthy();
    },
    Saved: ({ canvasElement }: { canvasElement: HTMLElement }) =>
      expect(within(canvasElement).getByRole("status").textContent).toBe("Saved."),
    "Blocked lane": ({ canvasElement }: { canvasElement: HTMLElement }) =>
      expect(within(canvasElement).getByRole("alert").textContent).toBe("Some lanes are not available for this account."),
    Saving: async ({ args, canvasElement }: { args: LanesPageViewProps; canvasElement: HTMLElement }) => {
      clearAllMocks();
      const button = within(canvasElement).getByRole("button", { name: "Saving…" });
      button.click();
      await expect(args.onSubmitLanes).not.toHaveBeenCalled();
      await expect(button.getAttribute("aria-disabled")).toBe("true");
    },
    "Not a member": ({ canvasElement }: { canvasElement: HTMLElement }) =>
      expect(within(canvasElement).getByRole("heading", { level: 1, name: "You haven't joined yet." })).toBeTruthy(),
    Held: ({ canvasElement }: { canvasElement: HTMLElement }) =>
      expect(within(canvasElement).getByRole("heading", { level: 1, name: "We need to check this number" })).toBeTruthy(),
  },
};
