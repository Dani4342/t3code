import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layerMemory()));

layer("033_ProjectionThreadsParentThread", (it) => {
  it.effect("is idempotent and preserves legacy rows with null new columns", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 32 });
      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          created_at,
          updated_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan
        ) VALUES (
          'thread-legacy',
          'project-legacy',
          'Legacy thread',
          '{"instanceId":"codex","model":"gpt-5-codex"}',
          'approval-required',
          'default',
          '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z',
          0,
          0,
          0
        )
      `;

      yield* runMigrations({ toMigrationInclusive: 33 });
      yield* runMigrations({ toMigrationInclusive: 33 });

      const rows = yield* sql<{
        readonly threadId: string;
        readonly parentThreadId: string | null;
        readonly agentRole: string | null;
      }>`
        SELECT
          thread_id AS "threadId",
          parent_thread_id AS "parentThreadId",
          agent_role AS "agentRole"
        FROM projection_threads
        WHERE thread_id = 'thread-legacy'
      `;
      assert.deepStrictEqual(rows, [
        {
          threadId: "thread-legacy",
          parentThreadId: null,
          agentRole: null,
        },
      ]);

      const indexes = yield* sql<{ readonly name: string }>`
        PRAGMA index_list(projection_threads)
      `;
      assert.ok(indexes.some((index) => index.name === "idx_projection_threads_parent_thread"));
    }),
  );
});
