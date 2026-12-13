// Generated from packages/core/src/vibe/opsAlertShell.vibe. Run pnpm run spec:sync.
export type AlertLevel = "warn" | "bad";
export interface Alert {
    key: string;
    level: AlertLevel;
    count: number;
    text: string;
    /** A higher count can send another notice at the same level. */
    bump?: boolean;
}
export interface AlertState {
    key: string;
    level: AlertLevel;
    count: number;
    text: string;
    open: boolean;
    firstAt: number;
    lastAt: number;
    lastSentAt?: number;
    lastSentLevel?: AlertLevel;
    lastSentCount?: number;
}
export interface AlertTx {
    /** @throws {never} */
    load(): Promise<AlertState[]>;
    /** @throws {never} */
    save(states: AlertState[]): Promise<void>;
    /** @throws {never} */
    postsSince(since: number): Promise<number>;
    /** @throws {never} */
    reservePost(at: number, notices: Notice[], episodes: AlertState[]): Promise<string>;
    /** @throws {never} */
    recordPost(key: string, accepted: boolean | undefined, episodes: AlertState[]): Promise<void>;
}
export interface Notice {
    key: string;
    level: AlertLevel;
    count: number;
    text: string;
    state: "firing" | "resolved";
}
export interface DispatchResult {
    notices: Notice[];
    posted: boolean;
    ok: boolean;
    held: number;
    open: {
        key: string;
        level: AlertLevel;
        count: number;
    }[];
    postsLastHour: number;
}
interface DispatchOptions {
    now: number;
    repeatMs: number;
    maxPostsPerHour: number;
    /** @throws {never} */
    sourceReadable(key: string): boolean;
    /** @throws {never} */
    post(notices: Notice[], key: string): Promise<boolean>;
}
/** @throws {never} */
export declare function dispatchOperationsAlerts(alerts: Alert[], tx: AlertTx, options: DispatchOptions): Promise<DispatchResult>;
export {};
