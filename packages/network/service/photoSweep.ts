import type { SQL } from "@thenetwork/core/runtime/postgres";
import { canBeMatched } from "../../core/src/policy.ts";
import { effectiveAgesOf } from "./snapshot.ts";
import type { AppId } from "@thenetwork/platform/apps";
import { PHOTO_APPS, type PhotoHolder, type PhotoService } from "@thenetwork/platform/photos";
import { LIVE_MEMBERSHIP_STATES } from "./photoIntake.ts";

interface PhotoSweepRuntime { app: { id: AppId }; scoped<T>(fn: (tx: SQL) => Promise<T>): Promise<T> }

interface PhotoSweepDeps {
  photos: PhotoService;
  runtimes: readonly PhotoSweepRuntime[];
  dropRatings: (personId: string, app: AppId) => Promise<void>;
  log: (s: string) => void;
  now: () => number;
}

const SWEEP_LIMIT = 64;
const RATED_PAGE = 512;

export async function sweepPhotos(d: PhotoSweepDeps): Promise<void> {
  const apps = new Map<AppId, PhotoSweepRuntime>();
  for (const rt of d.runtimes) if (PHOTO_APPS.includes(rt.app.id) && !apps.has(rt.app.id)) apps.set(rt.app.id, rt);
  const failedChecks: PhotoHolder[] = [];
  for (const [app, rt] of apps) {
    const rows = await rt.scoped(tx => tx<{ person_id: string }[]>`select distinct m.person_id::text as person_id from network.facets f
      join network.members m on m.app_id = f.app_id and m.id = f.member_id
      where f.app_id = ${app} and f.id = m.id || ':verify:age' and 'verify:age:fail' = any(f.tags) and m.person_id is not null
        and exists (select 1 from platform.photos ph where ph.person_id = m.person_id and ph.app_id = ${app} and ph.deleted_at is null)
      order by 1 limit ${SWEEP_LIMIT}`).catch((e: Error) => {
      d.log(`[photos] sweep: failed age checks on ${app} wait for the next tick: ${e.message}`);
      return [];
    });
    failedChecks.push(...rows.map(r => ({ personId: r.person_id, app })));
  }
  await d.photos.sweep(failedChecks);
  for (const [app, rt] of apps) {
    let rated: { person_id: string }[];
    try {
      rated = await rt.scoped(async tx => {
        const due = new Set<string>();
        let after = { person: "", member: "" };
        for (;;) {
          const rows = await tx<{ person_id: string; member_id: string; other_reason: boolean }[]>`select distinct m.person_id::text as person_id, m.id as member_id,
            (p.id is null or p.deleted_at is not null
              or ms.state is null or not (ms.state = any(${[...LIVE_MEMBERSHIP_STATES]}))
              or not exists (select 1 from platform.photos ph where ph.person_id = m.person_id and ph.app_id = ${app} and ph.stored_at is not null and ph.deleted_at is null)
              or exists (select 1 from network.facets v where v.app_id = ${app} and v.id = m.id || ':verify:age' and 'verify:age:fail' = any(v.tags))) as other_reason
            from network.facets f
            join network.members m on m.app_id = f.app_id and m.id = f.member_id
            left join platform.people p on p.id = m.person_id
            left join platform.memberships ms on ms.person_id = m.person_id and ms.app_id = f.app_id
            where f.app_id = ${app} and m.person_id is not null
              and (f.id = m.id || ':appearance' or (f.source = 'photo_rater' and f.privacy_scope = 'agent_private'))
              and (m.person_id::text, m.id) > (${after.person}, ${after.member})
            order by 1, 2 limit ${RATED_PAGE}`;
          const ages = await effectiveAgesOf(tx, app, rows.filter(r => !r.other_reason).map(r => r.member_id), d.now());
          for (const r of rows) {
            if (r.other_reason || !canBeMatched(ages.get(r.member_id))) due.add(r.person_id);
            if (due.size >= SWEEP_LIMIT) return [...due].map(person_id => ({ person_id }));
          }
          if (rows.length < RATED_PAGE) return [...due].map(person_id => ({ person_id }));
          const last = rows[rows.length - 1]!;
          after = { person: last.person_id, member: last.member_id };
        }
      });
    } catch (e) {
      d.log(`[photos] sweep: rated photos on ${app} wait for the next tick: ${(e as Error).message}`);
      continue;
    }
    for (const r of rated) {
      try {
        if (!(await d.photos.ratingAllowed(r.person_id, app))) await d.dropRatings(r.person_id, app);
      } catch (e) {
        d.log(`[photos] sweep: the rating of ${r.person_id} on ${app} failed and waits for the next tick: ${(e as Error).message}`);
      }
    }
  }
}
