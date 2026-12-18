import { isAppId, publicAppId, toAppId, type AppId, type PublicAppId } from "../types.ts";
import type { TurnRequest as WireRequest, TurnResponse as WireResponse } from "./contract.ts";

/** The pinned Eliza plugin names app constructors after the capitalized wire ID. */
type ElizaApp = `${Capitalize<PublicAppId>}App`;
export function elizaAppTag(app: AppId): ElizaApp {
  const id = publicAppId(app);
  return `${id[0]!.toUpperCase()}${id.slice(1)}App` as ElizaApp;
}

// The inbox persists canonical IDs. Only Eliza's signed JSON carries public IDs.
export type TurnRequest = Omit<WireRequest, "app"> & { app?: AppId };
type Handled = Extract<WireResponse, { outcome: "handled" }>;
export type TurnResponse =
  | Extract<WireResponse, { outcome: "ignored" }>
  | (Omit<Extract<WireResponse, { outcome: "open" }>, "app"> & { app: AppId })
  | (Omit<Handled, "app" | "consent"> & {
      app: AppId | null;
      consent?: Omit<NonNullable<Handled["consent"]>, "app"> & { app: AppId | null };
    });

/** Encode before signing. Consent, calendar and profile proofs also have nested app fields. */
export function cloudJson(payload: object): string {
  return JSON.stringify(payload, (key, value) => key === "app" && isAppId(value) ? publicAppId(value) : value);
}

/** Verify and hash the original bytes. Leave unknown app values for the endpoint validator to reject. */
export function parseCloudJson(raw: string): unknown {
  return JSON.parse(raw, (key, value) => key === "app" ? toAppId(value) ?? value : value);
}
