import { resolve } from "node:path";
import type { Clock } from "../../core/src/clock.ts";
import { setGlobalTrajectoryRecorder } from "../../core/src/llm.ts";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import {
  BufferedTrajectoryWriter,
  LocalFsTrajectoryBlobStore,
  MemoryTrajectoryBlobStore,
  MemoryTrajectoryKeyRing,
  PgTrajectoryKeyRing,
  PgTrajectoryManifestStore,
  trajectoryBlobStoreFromEnv,
  type TrajectoryBlobStore,
  type TrajectoryKeyRing,
  type TrajectoryManifestStore,
} from "@thenetwork/core/trajectory";
import { devShortcutsAllowed } from "@thenetwork/platform/env";

export interface TrajectorySystemOptions {
  readonly sql?: SQL;
  readonly env?: Record<string, string | undefined>;
  readonly clock: Clock;
  readonly workerId?: string;
  readonly log?: (line: string) => void;
  readonly registerGlobal?: boolean;
  readonly blobStore?: TrajectoryBlobStore;
  readonly manifestStore?: TrajectoryManifestStore;
  readonly keyRing?: TrajectoryKeyRing;
  readonly defaultLocalDir?: string;
}

export interface TrajectorySystem {
  readonly writer: BufferedTrajectoryWriter;
  readonly driver: TrajectoryBlobStore["kind"];
  readonly hasManifestStore: boolean;
  readonly hasKeyRing: boolean;
  shutdown(): Promise<void>;
}

function resolveMasterKey(env: Record<string, string | undefined>): string | undefined {
  const configured = env.TRAJECTORY_MASTER_KEY?.trim();
  if (configured && Buffer.byteLength(configured, "utf8") >= 32) return configured;
  if (devShortcutsAllowed(env)) {
    const seed = env.PLATFORM_HASH_KEY?.trim() || "dev-only-platform-hash-key";
    return `dev-trajectory-master-key:${seed}`.padEnd(48, "0");
  }
  return undefined;
}

async function tableExists(sql: SQL, regclass: string): Promise<boolean> {
  try {
    const [row] = await sql<{ exists: boolean }[]>`select to_regclass(${regclass}) is not null as exists`;
    return row?.exists === true;
  } catch {
    return false;
  }
}

export async function createTrajectorySystem(options: TrajectorySystemOptions): Promise<TrajectorySystem> {
  const env = options.env ?? process.env;
  const log = options.log ?? (() => {});
  let blobStore = options.blobStore;
  if (!blobStore) {
    try {
      const fromEnv = trajectoryBlobStoreFromEnv(env);
      // An explicit TRAJECTORY_STORAGE choice wins as-is (memory stays in
      // memory in dev); only the unset-storage dev default honours
      // defaultLocalDir, as before.
      blobStore =
        fromEnv.kind === "local" && !env.TRAJECTORY_STORAGE && devShortcutsAllowed(env) && options.defaultLocalDir
          ? new LocalFsTrajectoryBlobStore(resolve(options.defaultLocalDir))
          : fromEnv;
    } catch (err) {
      log(`[trajectory] blob store env config invalid, using fallback: ${(err as Error).message}`);
      blobStore = devShortcutsAllowed(env)
        ? new LocalFsTrajectoryBlobStore(resolve(options.defaultLocalDir ?? "runs/trajectories"))
        : new MemoryTrajectoryBlobStore();
    }
  }

  let manifestStore = options.manifestStore;
  if (!manifestStore && options.sql && (await tableExists(options.sql, "analytics.trajectory_manifests"))) {
    manifestStore = new PgTrajectoryManifestStore(options.sql);
  }

  let keyRing = options.keyRing;
  if (!keyRing) {
    const masterKey = resolveMasterKey(env);
    if (masterKey) {
      if (options.sql && (await tableExists(options.sql, "analytics.trajectory_deks"))) {
        keyRing = new PgTrajectoryKeyRing({ sql: options.sql, masterKey, clock: options.clock });
      } else {
        keyRing = new MemoryTrajectoryKeyRing(masterKey);
      }
    }
  }

  const workerId = options.workerId ?? env.NETWORK_SERVICE_INSTANCE ?? env.RAILWAY_REPLICA_ID ?? `backend-${process.pid}`;
  const writer = new BufferedTrajectoryWriter({
    workerId,
    blobStore,
    ...(manifestStore ? { manifestStore } : {}),
    ...(keyRing ? { keyRing } : {}),
    clock: options.clock,
    onError: err => log(`[trajectory] flush error: ${err.message}`),
  });

  const registerGlobal = options.registerGlobal ?? true;
  const recorder = (span: Parameters<BufferedTrajectoryWriter["record"]>[0]) => writer.record(span);
  if (registerGlobal) setGlobalTrajectoryRecorder(recorder);

  let closed = false;
  return {
    writer,
    driver: blobStore.kind,
    hasManifestStore: !!manifestStore,
    hasKeyRing: !!keyRing,
    async shutdown() {
      if (closed) return;
      closed = true;
      if (registerGlobal) setGlobalTrajectoryRecorder(undefined);
      await writer.shutdown();
    },
  };
}
