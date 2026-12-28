// GENERATED from spec/backendHealth.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Tell operators when a backend cannot serve / Admit the check before reading the database (spec/backendHealth.md) */
export type HealthStatus = "Ready" | "Draining" | "DatabaseDown" | "TickLate";
/** Story: Tell operators when a backend cannot serve / Admit the check before reading the database (spec/backendHealth.md) */
export type BackendHealth =
  | { tag: "CheckingAdmission" }
  | { tag: "CheckingDatabase" }
  | { tag: "CheckingTicks" }
  | { tag: "Reported"; status: HealthStatus };

/** One variant per transition in the spec. */
export type Event =
  | { type: "checkAdmission"; serving: boolean }
  | { type: "checkDatabase"; reachable: boolean }
  | { type: "checkTicks"; late: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/backendHealth.md","transitions":{"checkAdmission":"Story: Tell operators when a backend cannot serve / Admit the check before reading the database","checkDatabase":"Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping","checkTicks":"Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping"},"guards":{"checkAdmission":"Story: Tell operators when a backend cannot serve / Admit the check before reading the database","checkDatabase":"Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping","checkTicks":"Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping"},"schemas":{"HealthStatus":"Story: Tell operators when a backend cannot serve / Admit the check before reading the database","BackendHealth":"Story: Tell operators when a backend cannot serve / Admit the check before reading the database"}};

/** Story: Tell operators when a backend cannot serve / Admit the check before reading the database (spec/backendHealth.md) */
export const initial: BackendHealth = ({ tag: "CheckingAdmission" } as BackendHealth);

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: BackendHealth): boolean {
  return true;
}

/** Story: Tell operators when a backend cannot serve / Admit the check before reading the database (spec/backendHealth.md) @throws {never} */
//@ pure
export function reportsStatus(s: BackendHealth, status: HealthStatus): boolean {
  return s.tag === "Reported" ? s.status === status : false;
}

/** Story: Tell operators when a backend cannot serve / Admit the check before reading the database (spec/backendHealth.md) @throws {never} */
//@ pure
export function canCheckAdmission(s: BackendHealth): boolean {
  return s.tag === "CheckingAdmission" ? true : false;
}

/** Story: Tell operators when a backend cannot serve / Admit the check before reading the database (spec/backendHealth.md) @throws {never} */
//@ pure
export function checkAdmission(s: BackendHealth, serving: boolean): BackendHealth {
  //@ ensures (inv(s) && canCheckAdmission(s)) ==> stepReportIsFinal(s, \result)
  return serving ? ({ tag: "CheckingDatabase" } as BackendHealth) : ({ tag: "Reported", status: "Draining" } as BackendHealth);
}

/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} */
//@ pure
export function canCheckDatabase(s: BackendHealth): boolean {
  return s.tag === "CheckingDatabase" ? true : false;
}

/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} */
//@ pure
export function checkDatabase(s: BackendHealth, reachable: boolean): BackendHealth {
  //@ ensures (inv(s) && canCheckDatabase(s)) ==> stepReportIsFinal(s, \result)
  return reachable ? ({ tag: "CheckingTicks" } as BackendHealth) : ({ tag: "Reported", status: "DatabaseDown" } as BackendHealth);
}

/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} */
//@ pure
export function canCheckTicks(s: BackendHealth): boolean {
  return s.tag === "CheckingTicks" ? true : false;
}

/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} */
//@ pure
export function checkTicks(s: BackendHealth, late: boolean): BackendHealth {
  //@ ensures (inv(s) && canCheckTicks(s)) ==> stepReportIsFinal(s, \result)
  return ({ tag: "Reported", status: late ? "TickLate" : "Ready" } as BackendHealth);
}

/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} */
//@ pure
export function stepReportIsFinal(before: BackendHealth, after: BackendHealth): boolean {
  return before.tag === "Reported" ? equal_backendHealth(after, before) : true;
}

/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} */
//@ pure
export function sometimesReportsReady(s: BackendHealth): boolean {
  return reportsStatus(s, "Ready");
}

/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} */
//@ pure
export function sometimesReportsDraining(s: BackendHealth): boolean {
  return reportsStatus(s, "Draining");
}

/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} */
//@ pure
export function sometimesReportsDatabaseDown(s: BackendHealth): boolean {
  return reportsStatus(s, "DatabaseDown");
}

/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} */
//@ pure
export function sometimesReportsLateTick(s: BackendHealth): boolean {
  return reportsStatus(s, "TickLate");
}

function adapter_field_backendHealth(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: BackendHealth, event: Event): boolean {
  if (event.type === "checkAdmission") return canCheckAdmission(current);
  if (event.type === "checkDatabase") return canCheckDatabase(current);
  if (event.type === "checkTicks") return canCheckTicks(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: BackendHealth, event: Event): BackendHealth {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "checkAdmission") return canCheckAdmission(current) ? checkAdmission(current, event.serving) : current;
  if (event.type === "checkDatabase") return canCheckDatabase(current) ? checkDatabase(current, event.reachable) : current;
  if (event.type === "checkTicks") return canCheckTicks(current) ? checkTicks(current, event.late) : current;
  return current;
}

/**
 * Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program:
 * the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy
 * with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never}
 */
//@ skip
export function parseEvent(x: unknown): Event | undefined {
  try {
    if (typeof x !== "object" || x === null || Array.isArray(x)) return undefined;
    const raw = x as Record<string, unknown>;
    const type = Object.hasOwn(raw, "type") ? raw.type : undefined;
    if (type === "checkAdmission") { const r0 = Object.hasOwn(raw, "serving") ? raw["serving"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkAdmission", serving: p0 }; }
    if (type === "checkDatabase") { const r0 = Object.hasOwn(raw, "reachable") ? raw["reachable"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkDatabase", reachable: p0 }; }
    if (type === "checkTicks") { const r0 = Object.hasOwn(raw, "late") ? raw["late"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkTicks", late: p0 }; }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must
 * have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing
 * twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller
 * keeps can change it afterwards. @throws {never}
 */
//@ skip
export function parseState(x: unknown): BackendHealth | undefined {
  try {
    const parse_BackendHealth = (v: unknown): BackendHealth | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const tag0 = adapter_field_backendHealth(o0, "tag"); if (tag0 === "CheckingAdmission") { if (Reflect.ownKeys(o0).length !== 1) return undefined; return { tag: "CheckingAdmission" }; } if (tag0 === "CheckingDatabase") { if (Reflect.ownKeys(o0).length !== 1) return undefined; return { tag: "CheckingDatabase" }; } if (tag0 === "CheckingTicks") { if (Reflect.ownKeys(o0).length !== 1) return undefined; return { tag: "CheckingTicks" }; } if (tag0 === "Reported") { if (Reflect.ownKeys(o0).length !== 2) return undefined; const a0_3_r0 = adapter_field_backendHealth(o0, "status"); const a0_3_v0 = (a0_3_r0 === "Ready" || a0_3_r0 === "Draining" || a0_3_r0 === "DatabaseDown" || a0_3_r0 === "TickLate") ? a0_3_r0 : undefined; if (a0_3_v0 === undefined) return undefined; return { tag: "Reported", status: a0_3_v0 }; } return undefined; };
    const parsed: BackendHealth | undefined = parse_BackendHealth(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): BackendHealth {
  //@ ensures inv(\result)
  return initial;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_backendHealth(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_backendHealth(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_backendHealth((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
