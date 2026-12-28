// Generated from spec/backendLifecycle.md via Vibestack and VibeLang. Run pnpm run spec:sync.
import * as adapter_runtime from "./_machine.ts";
import type { BackendLifecycle, Event } from "./backendLifecycle.ts";
/** @throws {never} */
export declare const adapter_rules: {
    readonly source: string;
    readonly transitions: Readonly<Record<string, string>>;
    readonly guards: Readonly<Record<string, string>>;
    readonly schemas: Readonly<Record<string, string>>;
};
/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} */
export declare const initial: BackendLifecycle;
/** Every `always` rule at once. Holds initially and after every transition. @throws {never} @throws {never} */
export declare function inv(current: BackendLifecycle): boolean;
/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function backendAcceptsWork(s: BackendLifecycle): boolean;
/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function canReserveTick(s: BackendLifecycle, tickKey: string): boolean;
/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function reserveTick(s: BackendLifecycle, tickKey: string): BackendLifecycle;
/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function canReleaseTick(s: BackendLifecycle, tickKey: string): boolean;
/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function releaseTick(s: BackendLifecycle, tickKey: string): BackendLifecycle;
/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function stepNewTicksRequireServing(before: BackendLifecycle, via: string, after: BackendLifecycle): boolean;
/** Story: Run one tick per worker at a time / A timer start records when tick monitoring began (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function canStartTimer(s: BackendLifecycle): boolean;
/** Story: Run one tick per worker at a time / A timer start records when tick monitoring began (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function startTimer(s: BackendLifecycle, at: number): BackendLifecycle;
/** Story: Run one tick per worker at a time / A timer start records when tick monitoring began (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function sometimesTimerStarts(s: BackendLifecycle): boolean;
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function canBeginShutdown(s: BackendLifecycle): boolean;
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function beginShutdown(s: BackendLifecycle): BackendLifecycle;
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function canRecordListenerDrain(s: BackendLifecycle): boolean;
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function recordListenerDrain(s: BackendLifecycle): BackendLifecycle;
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function ticksReleased(s: BackendLifecycle): boolean;
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function canSettleWorkDrain(s: BackendLifecycle, timedOut: boolean): boolean;
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function settleWorkDrain(s: BackendLifecycle, timedOut: boolean): BackendLifecycle;
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function canRecordBackendClose(s: BackendLifecycle): boolean;
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function recordBackendClose(s: BackendLifecycle): BackendLifecycle;
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function shutdownWasClean(s: BackendLifecycle): boolean;
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function stepDrainNeverReopens(before: BackendLifecycle, after: BackendLifecycle): boolean;
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function stepCleanDrainWaitsForListeners(before: BackendLifecycle, after: BackendLifecycle): boolean;
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function stepCleanDrainHasNoTicks(before: BackendLifecycle, after: BackendLifecycle): boolean;
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function sometimesClosesCleanly(s: BackendLifecycle): boolean;
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export declare function sometimesClosesAfterGrace(s: BackendLifecycle): boolean;
/** Do the rules allow this event in this state? @throws {never} @throws {never} */
export declare function enabled(current: BackendLifecycle, event: Event): boolean;
/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} @throws {never} */
export declare function step(current: BackendLifecycle, event: Event): BackendLifecycle;
/** Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program: the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export declare function parseEvent(x: unknown): Event | undefined;
/** Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export declare function parseState(x: unknown): BackendLifecycle | undefined;
/** @throws {never} */
export declare function snapshot_backendLifecycle<A>(value: A): A;
/** @throws {never} */
export declare function snapshot_in_backendLifecycle<A>(value: A): A;
/** @throws {never} */
export declare function snapshot_cache_set_backendLifecycle<S>(cache: Map<string, {
    readonly raw: string;
    readonly state: S;
}>, key: string, raw: string, state: S): void;
/** @throws {never} */
export declare function adapter_prove_backendLifecycle<A, B extends {
    readonly type: string;
}>(state: A, event: B): adapter_runtime.Proven<A, "backendLifecycle", B>;
/** @throws {never} */
export declare function adapter_stringify_backendLifecycle(value: unknown): string;
