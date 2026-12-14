import { resolve } from "node:path";
import type { Clock } from "../../core/src/clock.ts";
import { setGlobalTrajectoryRecorder } from "../../core/src/llm.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import {
  BufferedTrajectoryWriter,
  LocalFsTrajectoryBlobStore,
  archiveConfigured,
  MemoryTrajectoryKeyRing,
  PgTrajectoryKeyRing,
  PgTrajectoryManifestStore,
  trajectoryBlobStoreFromEnv,
  type TrajectoryBlobStore,
  type TrajectoryKeyRing,
  type TrajectoryManifestStore,
} from "../../core/src/trajectory/index.ts";
import { devShortcutsAllowed } from "../../platform/src/env.ts";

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
  readonly writer?: BufferedTrajectoryWriter;
  readonly driver: TrajectoryBlobStore["kind"] | "disabled";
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
  const deployed = !devShortcutsAllowed(env);
  if (deployed && !options.blobStore && !archiveConfigured(env)) {
    log("[trajectory] archive disabled, no R2 configuration");
    return { driver: "disabled", hasManifestStore: false, hasKeyRing: false, async shutdown() {} };
  }
  const configured = options.blobStore ?? trajectoryBlobStoreFromEnv(env);
  if (deployed && configured.kind !== "r2") throw new Error("TRAJECTORY_STORAGE=r2 is required for a deployed archive");
  const blobStore = !options.blobStore && configured.kind === "memory"
    ? new LocalFsTrajectoryBlobStore(resolve(options.defaultLocalDir ?? "runs/trajectories"))
    : configured;

  let manifestStore = options.manifestStore;
  if (!manifestStore && options.sql && (await tableExists(options.sql, "analytics.trajectory_manifests"))) {
    manifestStore = new PgTrajectoryManifestStore(options.sql);
  }

  if (deployed && !manifestStore) throw new Error("Trajectory manifest store unavailable");

  let keyRing = options.keyRing;
  if (!keyRing) {
    const masterKey = resolveMasterKey(env);
    if (masterKey) {
      if (options.sql && (await tableExists(options.sql, "analytics.trajectory_deks"))) {
        keyRing = new PgTrajectoryKeyRing({ sql: options.sql, masterKey, clock: options.clock });
      } else {
        if (deployed) throw new Error("Trajectory key store unavailable");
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
      if (registerGlobal) setGlobalTrajectoryRecorder(undefined);
      await writer.shutdown();
      closed = true;
    },
  };
}
