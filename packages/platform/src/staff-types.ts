export type Mode = "game" | "real";

/**
 * Staff roles (admin-console 4.1, platform plan 5.1). Each is held for one app or for every app
 * ("role@app", "role@*"). engineer: simulated worlds only (game mode, the lab). cross_app_safety: the
 * cross-app person view only, and only for every app ("@*").
 */
export type StaffRole = "admin" | "reviewer" | "safety" | "analyst" | "engineer" | "cross_app_safety";
export const STAFF_ROLES: readonly StaffRole[] = ["admin", "reviewer", "safety", "analyst", "engineer", "cross_app_safety"];
/** One role for one app ("ntwrk", "slop", ...) or for every app ("*"). */
export interface RoleGrant { role: StaffRole; app: string }
export interface StaffUser {
  /** An email (SSO), or "token:<role>#<hash prefix>" for a static token (the token itself is never shown). */
  id: string;
  /** Every role held, for any app (display). Checks use `grants`. */
  roles: StaffRole[];
  /** The roles with their app. A grant without an app ("email:role") is "role@*". */
  grants: RoleGrant[];
  via: "token" | "sso";
  expiresAt?: number;
  secondFactor?: boolean;
}

export interface AuditEntry {
  id?: string | number;
  /** Wall-clock time (ms). */
  at: number;
  actor: string;
  roles: StaffRole[];
  /** read_member, read_timeline, read_member_app, read_photos, read_opportunity, reveal, reveal_revoke, review, safety_*, config, control, search, lab_run, read_audit, mode, read_person, open_person_app. */
  action: string;
  targetType?: "member" | "opportunity" | "case" | "config" | "run" | "search" | "mode" | "person" | "report" | "analytics" | "trajectory" | "mock" | "corporation";
  /** The app the request was about (network.staff_audit.app_id). Absent: no app (a mode switch). */
  app?: string;
  targetId?: string;
  reason?: string;
  mode?: Mode;
  ok: boolean;
  detail?: Record<string, unknown>;
}
