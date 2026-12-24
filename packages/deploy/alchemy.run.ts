import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import {
  PRODUCTION_BUCKETS,
  PRODUCTION_DOMAINS,
  provisionPagesSites,
  resolveDeployPolicy,
  resolveStateLayer,
} from "../../apps/site/deploy/alchemy-sites.ts";
import { assertStageGuard } from "../../.vibestack/packages/vibestack/src/alchemy.ts";

const THIRTY_FIVE_DAYS_SECONDS = 60 * 60 * 24 * 35;

export default Alchemy.Stack(
  "TheNetwork",
  {
    providers: Cloudflare.providers(),
    state: resolveStateLayer("alchemy/thenetwork/"),
  },
  Effect.gen(function* () {
    const stageName = yield* Alchemy.Stage;
    const isDev = yield* Alchemy.ALCHEMY_DEV.pipe(Effect.orElseSucceed(() => false));
    const { stageTarget, stageSlug, backendOrigin, commitSha } = resolveDeployPolicy(stageName);
    const isProduction = stageTarget.kind === "production";
    const isStaging = stageTarget.kind === "staging";
    const suffix = isProduction ? "" : `-${stageSlug}`;

    const photosBucketName = `ntwrk-photos${suffix}`;
    const backupsBucketName = `ntwrk-backups${suffix}`;
    const observatoryWorkerName = isProduction
      ? "network-observatory-production"
      : isStaging
        ? "network-observatory-staging"
        : `network-observatory-${stageSlug}`;
    const observatoryEnabled = process.env.OBSERVATORY_ENABLED === "true";
    const observatoryRuntimeConfig = process.env.OBSERVATORY_RUNTIME_CONFIG?.trim() || undefined;
    const observatoryDomain =
      isProduction && observatoryEnabled
        ? process.env.OBSERVATORY_DOMAIN?.trim() || "console.ntwrk.party"
        : undefined;

    assertStageGuard(stageTarget, {
      resourceIds: {
        photosBucket: photosBucketName,
        backupsBucket: backupsBucketName,
        observatoryWorker: observatoryWorkerName,
      },
      domains: observatoryDomain ? [observatoryDomain] : [],
      productionIds: [...PRODUCTION_BUCKETS, "network-observatory-production"],
      productionDomains: PRODUCTION_DOMAINS,
    });

    const sites = yield* provisionPagesSites({
      stageTarget,
      stageSlug,
      commitSha,
      backendOrigin,
      isDev,
    });

    const photosBucket = yield* Cloudflare.R2.Bucket("PhotosBucket", {
      name: photosBucketName,
      publicAccess: false,
    }).pipe(Alchemy.AdoptPolicy.adopt(true), Alchemy.RemovalPolicy.retain());

    const backupsBucket = yield* Cloudflare.R2.Bucket("BackupsBucket", {
      name: backupsBucketName,
      publicAccess: false,
      lifecycleRules: [
        {
          id: "expire-backups-35d",
          enabled: true,
          prefix: "",
          deleteObjectsTransition: {
            condition: {
              type: "Age",
              maxAge: THIRTY_FIVE_DAYS_SECONDS,
            },
          },
        },
      ],
    }).pipe(Alchemy.AdoptPolicy.adopt(true), Alchemy.RemovalPolicy.retain());

    const includeObservatory = !isDev || process.env.OBSERVATORY_DEV === "true";
    if (includeObservatory && !isDev && observatoryEnabled && !observatoryRuntimeConfig) {
      throw new Error("OBSERVATORY_RUNTIME_CONFIG is required when OBSERVATORY_ENABLED=true");
    }
    const observatory = includeObservatory
      ? yield* Cloudflare.Worker("Observatory", {
          name: observatoryWorkerName,
          main: "./apps/observatory/deploy/worker.ts",
          compatibility: {
            date: "2026-09-28",
            flags: ["nodejs_compat"],
          },
          workersDev: { enabled: false, previewsEnabled: false },
          observability: { enabled: true },
          ...(observatoryDomain ? { domain: observatoryDomain } : {}),
          env: {
            CONSOLE: Cloudflare.Container("ObservatoryConsole", {
              className: "ObservatoryConsole",
              context: ".",
              dockerfile: "apps/backend/Dockerfile",
              instanceType: "standard-1",
              maxInstances: 1,
            }),
            PLATFORM_ENV: isProduction ? "production" : "staging",
            OBSERVATORY_ENABLED: observatoryEnabled ? "true" : "false",
            BUILD_ID: commitSha,
            ...(observatoryRuntimeConfig
              ? { OBSERVATORY_RUNTIME_CONFIG: Redacted.make(observatoryRuntimeConfig) }
              : {}),
          },
        }).pipe(Alchemy.AdoptPolicy.adopt(true), Alchemy.RemovalPolicy.retain())
      : undefined;

    return {
      stage: stageTarget.stage,
      backendOrigin,
      commitSha,
      sites,
      buckets: {
        photos: photosBucket.bucketName,
        backups: backupsBucket.bucketName,
      },
      ...(observatory
        ? {
            observatory: {
              workerName: observatory.workerName,
              enabled: observatoryEnabled,
              ...(observatoryDomain ? { domain: observatoryDomain } : {}),
            },
          }
        : {}),
    };
  }),
);
