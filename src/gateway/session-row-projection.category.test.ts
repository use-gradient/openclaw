import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFixtureLifetime } from "../../test/helpers/fixture-lifetime.js";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { MAX_SESSION_ROW_FACTS_KEYS } from "../config/sessions/session-transcript-worker.types.js";
import { DEFAULT_WORKER_PENDING_TASKS } from "../infra/worker-task-capacity.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { SessionRowFactsPending, withReadySessionRows } from "./session-row-prepared-read.js";
import { writeRow } from "./session-row-projection-read-fixtures.test-support.js";
import {
  createTestProjection,
  holdForeground,
  watchRowFacts as observeRowFacts,
} from "./session-row-projection.read-fixture.test-support.js";
import { listProjectedSessions } from "./session-utils-list.js";

const fixtureLifetime = createFixtureLifetime();
// Hold GatewayScheduler timeouts so WAL maintenance stays outside the request SQL budget.
beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(async () => {
  try {
    await fixtureLifetime.cleanup();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

const cfg = { agents: { entries: { main: {} } } };

function withCategoryState(run: () => Promise<void>) {
  return fixtureLifetime.run(() => withOpenClawTestState({ scenario: "minimal" }, run));
}

function invalidateCategories(queries: readonly { key: string }[]) {
  sessionChanges.emitBatch(
    queries.map(({ key }) => ({ sessionKey: key, factsInvalidated: "category" as const })),
  );
}

it.for(["search", "full", "overflow"] as const)(
  "prepares evicted category facts through %s reads",
  async (mode) => {
    await withCategoryState(async () => {
      const overflow = mode === "overflow";
      const count = overflow ? DEFAULT_WORKER_PENDING_TASKS * MAX_SESSION_ROW_FACTS_KEYS + 1 : 101;
      const queries = Array.from({ length: count }, (_, index) => ({
        agentId: "main",
        key: `agent:main:cold-category-${index}`,
      }));
      const oldest = queries[0]!;
      for (const query of queries) {
        writeRow(query.key, {
          archivedAt: 1,
          category: "Work",
          ...(!overflow && query === oldest ? { label: "Cold category target" } : {}),
        });
      }
      using _ = holdForeground();
      using projection = await createTestProjection({ cfg, modelCatalog: [] });
      let sql: ReturnType<typeof observeHostDataSql> | undefined;
      try {
        await withReadySessionRows(
          projection,
          () => queries.slice(0, 101),
          (read) => {
            // Invalidate while pinned; release must preserve unresolved facts when demoting.
            for (const query of queries.slice(0, 101)) {
              expect(read.describe(query)?.entry.category).toBe("Work");
            }
            invalidateCategories(overflow ? queries : [oldest]);
          },
        );
        const materialized = projection.materializedCount;
        expect(materialized).toBe(101);
        expect(projection.capture(oldest)?.materialized).toBeUndefined();
        const reads: string[][] = [];
        observeRowFacts((owner) => async (input) => {
          reads.push([...input.sessionKeys]);
          return owner.readRowFacts(input);
        });
        sql = observeHostDataSql();
        const prepare = async () => {
          expect(projection.sharingTargetState(oldest)).toEqual({ status: "pending" });
          if (overflow) {
            for (const metadataPrepared of [false, true]) {
              expect(() => projection.selectEntries({ key: oldest.key }, metadataPrepared)).toThrow(
                SessionRowFactsPending,
              );
            }
            await projection.prepareMembership();
            expect(projection.needsMembershipPreparation()).toBe(false);
            expect(projection.selectEntries({ key: oldest.key }, true)).toHaveLength(1);
            expect([...new Set(reads.flat())].toSorted()).toEqual(
              queries.map(({ key }) => key).toSorted(),
            );
            for (const query of queries) {
              expect(projection.sharingTargetState(query)).toMatchObject({ status: "ready" });
              expect(projection.capture(query)?.sharingEntry?.category).toBe("Work");
            }
          } else {
            expect.soft(projection.needsSelectionPreparation()).toBe(true);
            if (mode === "search") {
              const result = await listProjectedSessions({
                projection,
                opts: { archived: "all", search: "Cold category target", limit: 1 },
              });
              expect(result.sessions.map(({ key }) => key)).toEqual([oldest.key]);
            } else {
              await projection.ensureMaterialized();
            }
            expect(projection.sharingTargetState(oldest)).toMatchObject({ status: "ready" });
            expect(projection.sharingTarget(oldest)?.entry.category).toBe("Work");
            expect(projection.materializedCount - materialized).toBe(mode === "search" ? 1 : 0);
          }
        };
        if (mode === "search") {
          await projection.withSelectionPreparation(prepare);
        } else {
          await prepare();
        }
        expect(reads.flat()).toContain(oldest.key);
        expect(reads.every((keys) => keys.length <= MAX_SESSION_ROW_FACTS_KEYS)).toBe(true);
        expect(sql.queries).toEqual([]);
      } finally {
        await projection.ensureMaterialized().catch(() => undefined);
        sql?.restore();
      }
    });
  },
);
