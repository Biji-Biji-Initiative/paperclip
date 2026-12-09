import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it, afterEach } from "vitest";
import postgres from "postgres";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const cleanups: Array<() => Promise<void>> = [];
const support = await getEmbeddedPostgresTestSupport();
const d = support.supported ? describe : describe.skip;

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

d("heartbeat context_snapshot expression index migration", () => {
  it("applies full migration chain and uses the new indexes", async () => {
    const dbh = await startEmbeddedPostgresTestDatabase("pap16575-idx-");
    cleanups.push(() => dbh.cleanup());
    const sql = postgres(dbh.connectionString, { max: 1 });
    cleanups.push(async () => { await sql.end(); });

    const idx = await sql`SELECT indexname FROM pg_indexes WHERE tablename IN ('heartbeat_runs','agent_wakeup_requests')`;
    const names = idx.map((r) => r.indexname as string);
    expect(names).toContain("heartbeat_runs_company_ctx_issue_created_idx");
    expect(names).toContain("heartbeat_runs_company_ctx_task_created_idx");
    expect(names).toContain("heartbeat_runs_company_ctx_taskkey_created_idx");
    expect(names).toContain("agent_wakeup_requests_company_payload_issue_idx");

    await sql.unsafe("SET enable_seqscan = off");
    const plan = await sql.unsafe(
      "EXPLAIN SELECT id FROM heartbeat_runs WHERE company_id = '00000000-0000-0000-0000-000000000001' AND context_snapshot ->> 'issueId' = 'x' ORDER BY created_at DESC, id DESC LIMIT 1",
    );
    const planText = plan.map((r) => Object.values(r)[0]).join("\n");
    expect(planText).toContain("heartbeat_runs_company_ctx_issue_created_idx");

    const taskPlan = await sql.unsafe(
      "EXPLAIN SELECT id FROM heartbeat_runs WHERE company_id = '00000000-0000-0000-0000-000000000001' AND context_snapshot ->> 'taskId' = 'x' ORDER BY created_at DESC, id DESC LIMIT 1",
    );
    const taskText = taskPlan.map((r) => Object.values(r)[0]).join("\n");
    expect(taskText).toContain("heartbeat_runs_company_ctx_task_created_idx");

    // The productivity-review run scope ORs issueId/taskId/taskKey; all three
    // expression indexes must exist so the planner can BitmapOr at real row
    // counts instead of detoasting every run snapshot for the agent. An empty
    // table plans a single index scan, so assert the taskKey index directly.
    const taskKeyPlan = await sql.unsafe(
      "EXPLAIN SELECT id FROM heartbeat_runs WHERE company_id = '00000000-0000-0000-0000-000000000001' AND context_snapshot ->> 'taskKey' = 'x' ORDER BY created_at DESC, id DESC LIMIT 1",
    );
    const taskKeyText = taskKeyPlan.map((r) => Object.values(r)[0]).join("\n");
    expect(taskKeyText).toContain("heartbeat_runs_company_ctx_taskkey_created_idx");

    const wakePlan = await sql.unsafe(
      "EXPLAIN SELECT id FROM agent_wakeup_requests WHERE company_id = '00000000-0000-0000-0000-000000000001' AND status = 'deferred_issue_execution' AND payload ->> 'issueId' = 'x' LIMIT 1",
    );
    const wakeText = wakePlan.map((r) => Object.values(r)[0]).join("\n");
    expect(wakeText).toContain("agent_wakeup_requests_company_payload_issue_idx");

    // Idempotency: re-running the migration statements against an already
    // migrated database must be a no-op, not an error.
    await rerunMigrationStatements(sql, "./migrations/0209_heartbeat_context_snapshot_indexes.sql");
    await rerunMigrationStatements(sql, "./migrations/0210_heartbeat_context_taskkey_index.sql");
  }, 240_000);

  // Production (Postgres 17, a few thousand runs carrying megabytes of prompt
  // data each) spent its CPU detoasting context_snapshot in two queries: the
  // redaction lookup seq-scanned because only one OR arm was indexed, and the
  // status-delivery join re-read every run's snapshot once per company issue.
  // An empty table plans differently, so seed a realistic shape and ANALYZE.
  it("lets redaction BitmapOr both issue arms and status delivery probe issues by id::text", async () => {
    const dbh = await startEmbeddedPostgresTestDatabase("detoast-idx-");
    cleanups.push(() => dbh.cleanup());
    const sql = postgres(dbh.connectionString, { max: 1 });
    cleanups.push(async () => { await sql.end(); });

    const indexes = await sql`
      SELECT tablename, indexname FROM pg_indexes
      WHERE indexname IN ('heartbeat_runs_company_ctx_paperclip_issue_idx', 'issues_company_id_text_idx')
      ORDER BY indexname`;
    expect(indexes.map((r) => `${r.tablename}.${r.indexname}`)).toEqual([
      "heartbeat_runs.heartbeat_runs_company_ctx_paperclip_issue_idx",
      "issues.issues_company_id_text_idx",
    ]);

    const companyId = "00000000-0000-0000-0000-000000000001";
    const agentId = "00000000-0000-0000-0000-0000000000a1";
    await sql`INSERT INTO companies (id, name) VALUES (${companyId}, 'Detoast Co')`;
    await sql`INSERT INTO agents (id, company_id, name) VALUES (${agentId}, ${companyId}, 'agent')`;
    await sql`INSERT INTO issues (company_id, title) SELECT ${companyId}, 'issue ' || g FROM generate_series(1, 2000) g`;
    await sql`
      INSERT INTO heartbeat_runs (company_id, agent_id, context_snapshot)
      SELECT ${companyId}, ${agentId}, jsonb_build_object(
        'issueId', gen_random_uuid()::text,
        'paperclipIssue', jsonb_build_object('id', gen_random_uuid()::text)
      )
      FROM generate_series(1, 4000) g`;
    await sql`
      UPDATE heartbeat_runs SET execution_status_delivery_id = gen_random_uuid()
      WHERE id IN (SELECT id FROM heartbeat_runs LIMIT 5)`;
    await sql.unsafe("ANALYZE heartbeat_runs");
    await sql.unsafe("ANALYZE issues");
    await sql.unsafe("SET enable_seqscan = off");

    // Mirrors run-secret-redaction valuesForIssue.
    const redaction = await planText(
      sql,
      `SELECT jsonb_build_object('paperclipSecretRedactions', context_snapshot -> 'paperclipSecretRedactions')
       FROM heartbeat_runs
       WHERE company_id = '${companyId}'
         AND (context_snapshot ->> 'issueId' = 'x' OR context_snapshot -> 'paperclipIssue' ->> 'id' = 'x')`,
    );
    expect(redaction).toContain("BitmapOr");
    expect(redaction).toContain("Bitmap Index Scan on heartbeat_runs_company_ctx_issue_created_idx");
    expect(redaction).toContain("Bitmap Index Scan on heartbeat_runs_company_ctx_paperclip_issue_idx");

    // Mirrors execution-status-delivery deliverExecutionStatuses.
    const delivery = await planText(
      sql,
      `SELECT heartbeat_runs.id, issues.id
       FROM heartbeat_runs
       LEFT JOIN issues ON issues.company_id = heartbeat_runs.company_id
         AND issues.id::text = coalesce(
           heartbeat_runs.native_issue_id::text,
           case when jsonb_typeof(heartbeat_runs.context_snapshot -> 'issueId') = 'string'
             then heartbeat_runs.context_snapshot ->> 'issueId' end
         )
       WHERE heartbeat_runs.execution_status_delivery_id IS NOT NULL
       LIMIT 100`,
    );
    expect(delivery).toMatch(
      /Index Scan using issues_company_id_text_idx on issues[\s\S]*Index Cond: \(\(company_id = heartbeat_runs\.company_id\) AND \(\(id\)::text = /,
    );

    // Production created both indexes live with CREATE INDEX CONCURRENTLY
    // under these names before 0307 shipped, so 0307 must be a no-op there.
    await rerunMigrationStatements(sql, "./migrations/0307_heartbeat_detoast_indexes.sql");
    const after = await sql`
      SELECT count(*)::int AS n FROM pg_indexes
      WHERE indexname IN ('heartbeat_runs_company_ctx_paperclip_issue_idx', 'issues_company_id_text_idx')`;
    expect(after[0]?.n).toBe(2);
  }, 240_000);
});

async function planText(sql: postgres.Sql, query: string): Promise<string> {
  const plan = await sql.unsafe(`EXPLAIN ${query}`);
  return plan.map((r) => Object.values(r)[0]).join("\n");
}

async function rerunMigrationStatements(sql: postgres.Sql, migration: string): Promise<void> {
  const migrationSql = await readFile(fileURLToPath(new URL(migration, import.meta.url)), "utf8");
  const statements = migrationSql
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  expect(statements.length).toBeGreaterThan(0);
  for (const statement of statements) {
    await sql.unsafe(statement);
  }
}
