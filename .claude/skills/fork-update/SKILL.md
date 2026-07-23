---
name: fork-update
description: Agentic update procedure for this fork's nested-subagent-threads feature. Use when merging/rebasing upstream t3code, after upgrading the Codex CLI, or when the user says "update the fork", "merge upstream", "pull upstream", "codex upgraded", or "subagent threads broke after update". Verifies the durable child-thread stack (contracts, migration 033, ingestion, Codex/Claude adapters, recursive sidebar) survives the update.
---

# Fork update: nested subagent threads

This fork carries the Work Explorer foundation on branch `t3code/work-explorer`
(landed in commit `75e00927a`): durable child threads (`parentThreadId`/`agentRole`
on the thread aggregate), migration `033_ProjectionThreadsParentThread`, task.\*
ingestion, Claude + Codex adapter emission, and the recursive sidebar tree.

Two update vectors, two procedures. Always finish with the Verification section.

## A. Upstream t3code merge

1. Preflight: clean working tree, on `t3code/work-explorer`. `git fetch upstream`.
2. **Migration collision check (silent-corruption risk — do this BEFORE merging):**
   ```bash
   git ls-tree upstream/main --name-only apps/server/src/persistence/Migrations/ | grep -E "^apps.*/(03[3-9]|0[4-9][0-9])_"
   ```
   If upstream added its own migration with id >= 33, renumber ours to the next
   free id: rename both `033_ProjectionThreadsParentThread.ts` and its `.test.ts`,
   and update BOTH registration sites in `apps/server/src/persistence/Migrations.ts`
   (import block and `migrationEntries` tuple). A DB that already ran our 033 will
   re-run the renamed migration — it is PRAGMA-guarded and idempotent, so that is safe.
3. `git merge upstream/main`. Expected conflict hotspots and how to resolve:
   - `apps/web/src/components/Sidebar.tsx` (~3000 lines, upstream-active): keep our
     child-tree rendering (`SidebarChildThreadRow`, `childrenByParentId`,
     `flattenChildThreadTree` usage) and the roots-only routing through
     `getVisibleThreadsForProject`; take upstream's changes elsewhere.
   - `packages/contracts/src/orchestration.ts`: our fields are additive
     (`parentThreadId`, `agentRole` with `withDecodingDefault(null)`) — keep them
     alongside whatever upstream adds.
   - `apps/server/src/orchestration/projector.ts` and
     `packages/client-runtime/src/state/threadReducer.ts` are MIRRORED folds —
     any conflict resolved in one must be resolved identically in the other.
   - `apps/server/src/orchestration/Layers/ProviderRuntimeIngestion.ts`: our child
     materialization block lives after the parent activity append, wrapped in its
     own catch. Preserve that ordering.
4. Run Verification below. Fix or delegate fixes for anything red before concluding.

## B. Codex CLI upgrade

Child detection rests on undocumented notification behavior of `codex app-server`
(`subAgentActivity` items + child-conversation notifications, enabled by launching
with `--enable multi_agent`). After any `codex` upgrade:

1. Probe the real protocol (spawns one tiny real subagent, ~30s, dumps every
   raw JSON-RPC message):
   ```bash
   node scripts/codex-collab-probe.ts
   ```
   Inspect its analysis/notifications output for:
   - `subAgentActivity` with `agentThreadId` + `agentPath` still arriving on spawn.
   - Child-conversation notifications (`turn/started`, `turn/completed`,
     final-answer `agentMessage`) still arriving.
   - Whether `agentsStates` / `receiverThreadIds` are now POPULATED — if yes, the
     dormant schema-based fallback in `CodexAdapter.ts` covers it automatically;
     consider promoting it to primary and simplifying.
2. If the app-server rejects `--enable multi_agent`, check `codex features list`
   for the renamed/graduated feature and update `appServerArgs` in
   `apps/server/src/provider/Layers/CodexAdapter.ts` (search `multi_agent`).
3. Run Verification below, then a live end-to-end: fresh chat, ask Codex to
   spawn a subagent, confirm the child appears nested in the sidebar and its
   final answer lands in the child transcript.

## C. Rebuild the desktop app (user's daily driver)

After any update lands (either vector), rebuild and reinstall the desktop app —
it bundles server + web, so code changes do NOT reach it until rebuilt:

```powershell
corepack pnpm@11.10.0 dist:desktop:artifact
```

Installer lands at `release\T3-Code-<version>-x64.exe`; run it to upgrade in
place (unsigned — SmartScreen prompts once). Notes: uses `~/.t3/userdata`
(migrations run automatically on first launch); WSL backend stays disabled
unless a Linux node-pty prebuild is supplied via `--wsl-prebuild` /
`T3CODE_DESKTOP_WSL_PREBUILD`.

## Verification (both vectors)

Use pinned pnpm only — PATH pnpm is 9.x and breaks the lockfile:

```powershell
corepack pnpm@11.10.0 exec vp test run apps/server/src/provider/Layers/CodexAdapter.test.ts apps/server/src/provider/Layers/CodexSessionRuntime.test.ts apps/server/src/orchestration/Layers/ProviderRuntimeIngestion.test.ts apps/server/src/orchestration/decider.delete.test.ts apps/server/src/orchestration/projector.test.ts apps/server/src/persistence/Migrations/033_ProjectionThreadsParentThread.test.ts packages/contracts/src/orchestration.test.ts packages/contracts/src/providerRuntime.test.ts packages/client-runtime/src/state/threadReducer.test.ts apps/web/src/components/Sidebar.logic.test.ts
corepack pnpm@11.10.0 --filter @t3tools/contracts typecheck
corepack pnpm@11.10.0 --filter t3 typecheck
corepack pnpm@11.10.0 --filter @t3tools/client-runtime typecheck
corepack pnpm@11.10.0 --filter @t3tools/web typecheck
corepack pnpm@11.10.0 --filter @t3tools/mobile typecheck
```

Notes: if `pnpm exec vp` fails to resolve on Windows use `.\node_modules\.bin\vp.CMD`;
`ProviderRuntimeIngestion.test.ts` can time out under batch CPU load — re-run it
isolated before treating it as a real failure. Never run repo-wide suites locally.

## Invariants (never break these)

- Contract fields stay additive with decode defaults: legacy events/rows/clients
  must decode with `parentThreadId`/`agentRole` = null.
- Migrations forward-only, PRAGMA-guarded, idempotent; registered twice in
  `Migrations.ts`.
- Server `projector.ts` and client `threadReducer.ts` folds stay in lockstep.
- One provider session per threadId (children get their own session rows).
- Child thread ids are `subagent:{parentThreadId}:{taskId}` — never change the
  scheme, or existing children duplicate on replay.
- Child materialization never precedes or aborts the parent activity append.
- MCP/local-agent tool calls never create child threads.
