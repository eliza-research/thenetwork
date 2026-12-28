// GENERATED from spec/participationBudgets.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Set how often Eliza can offer opportunities / A member's state sets the default initial invite cap (spec/participationBudgets.md) */
export interface OutreachBudget { limit: number; periodDays: number }

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/participationBudgets.md","transitions":{},"guards":{},"schemas":{"OutreachBudget":"Story: Set how often Eliza can offer opportunities / A member's state sets the default initial invite cap"}};

/** Story: Set how often Eliza can offer opportunities / A minor's solo offers have a smaller default cap (spec/participationBudgets.md) */
export const minorInitialInviteBudget: OutreachBudget = { limit: 1, periodDays: 7 };
/** Story: Receive separately budgeted plans and check-ins / Each separate lane has its own weekly cap (spec/participationBudgets.md) */
export const planInviteBudget: OutreachBudget = { limit: 1, periodDays: 7 };
/** Story: Receive separately budgeted plans and check-ins / Each separate lane has its own weekly cap (spec/participationBudgets.md) */
export const availabilityCheckInBudget: OutreachBudget = { limit: 1, periodDays: 7 };

/** Story: Set how often Eliza can offer opportunities / A member's state sets the default initial invite cap (spec/participationBudgets.md) @throws {never} */
//@ pure
export function initialInviteBudget(participation: string): OutreachBudget {
  return participation === "open" ? ({ limit: 4, periodDays: 7 } as OutreachBudget) : (participation === "quiet" ? ({ limit: 1, periodDays: 30 } as OutreachBudget) : (participation === "paused" ? ({ limit: 0, periodDays: 7 } as OutreachBudget) : ({ limit: 2, periodDays: 7 } as OutreachBudget)));
}

/** Story: Set how often Eliza can offer opportunities / The general unsolicited state lane excludes Receiving and Paused (spec/participationBudgets.md) @throws {never} */
//@ pure
export function unsolicitedStateBudget(participation: string): OutreachBudget {
  return participation === "receiving" ? ({ limit: 0, periodDays: 7 } as OutreachBudget) : initialInviteBudget(participation);
}

/** Story: Set how often Eliza can offer opportunities / The general unsolicited state lane excludes Receiving and Paused (spec/participationBudgets.md) @throws {never} */
//@ pure
export function lawNoGeneralUnsolicitedBudgetForReceivingOrPaused(participation: string): boolean {
  //@ ensures \result === true
  return !(participation === "receiving" || participation === "paused") || unsolicitedStateBudget(participation).limit === 0;
}

/** Story: Set how often Eliza can offer opportunities / A minor's solo offers have a smaller default cap (spec/participationBudgets.md) @throws {never} */
//@ pure
export function stricterInviteBudget(first: OutreachBudget, second: OutreachBudget): OutreachBudget {
  return exact_participationBudgets(first.limit * second.periodDays) < exact_participationBudgets(second.limit * first.periodDays) ? first : second;
}

/** Story: Set how often Eliza can offer opportunities / A minor's solo offers have a smaller default cap (spec/participationBudgets.md) @throws {never} */
//@ pure
export function minorInviteBudget(participation: string): OutreachBudget {
  return stricterInviteBudget(minorInitialInviteBudget, initialInviteBudget(participation));
}

/** Story: Set how often Eliza can offer opportunities / A minor's solo offers have a smaller default cap (spec/participationBudgets.md) @throws {never} */
//@ pure
export function lawMinorKeepsQuietBudget(participation: string): boolean {
  //@ ensures \result === true
  return !(participation === "quiet") || equal_participationBudgets(minorInviteBudget(participation), ({ limit: 1, periodDays: 30 } as OutreachBudget));
}

/** Story: Set how often Eliza can offer opportunities / A minor's solo offers have a smaller default cap (spec/participationBudgets.md) @throws {never} */
//@ pure
export function lawPausedMinorGetsNoInvites(participation: string): boolean {
  //@ ensures \result === true
  return !(participation === "paused") || minorInviteBudget(participation).limit === 0;
}

/** Story: Set how often Eliza can offer opportunities / A minor's solo offers have a smaller default cap (spec/participationBudgets.md) @throws {never} */
//@ pure
export function lawMinorNeverAboveOneInvite(participation: string): boolean {
  //@ ensures \result === true
  return minorInviteBudget(participation).limit <= 1;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_participationBudgets(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_participationBudgets(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_participationBudgets(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_participationBudgets((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
