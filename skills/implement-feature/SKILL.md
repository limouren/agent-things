---
name: implement-feature
description: Plan, slice, and deliver a new feature or a large set of features through a supervisor-and-worker workflow with a spec, per-slice tickets, independent review, and visual proof for UI changes. Use when implementing a new feature area, a multi-slice feature set, or a large refactor across multiple commits. Do not use for small, single-change fixes.
argument-hint: "[<feature-slug>]"
disable-model-invocation: false
---

# Implement feature

Deliver a new feature or a large set of features in reviewed vertical slices. Keep planning, decisions, and review in the main session (the **supervisor**), and delegate each slice to a fresh subagent (a **worker**).

**Workflow:**

1. Explore the codebase and align with the user on current state, vertical slices, and open decisions.
2. Write a durable spec and one ticket per slice under `.scratch/<feature>/` (git-ignored).
3. Dispatch each unblocked ticket to a fresh worker, review its commits and verification results, and check in at milestones.
4. Pause to update the spec and add refactor tickets when review or user feedback reveals a design change.
5. Finish with a complete verification summary, visual proof for any UI changes, and open items.

## Usage

```
/implement-feature [<feature-slug>]
```

- `<feature-slug>`: short kebab-case directory name under `.scratch/` (for example `billing-export`). If omitted, derive one from the feature request after step 0.

## Roles

- **Supervisor (main session):** explores the codebase, discusses trade-offs with the user, maintains `.scratch/<feature>/spec.md` and `issues/`, dispatches workers, independently reviews every ticket's diff and verification results, handles sensitive or stateful operations (secrets, deployments, live database changes, git history rewrites), and gives concise checkpoints. Do not implement feature tickets directly.
- **Worker (subagent):** starts with a fresh context for one ticket. Reads `spec.md`, its ticket, and repository instructions (`AGENTS.md`, `CLAUDE.md`, or equivalent). Implements only that ticket, runs the ticket's `Verify` checks, commits its changes, sets the ticket status to `ready-for-review`, and reports its commits, check results, visual proof (if UI), and uncertainties. If blocked or a check fails, it stops and reports the blocker instead of committing broken code or weakening tests.

### Spawning workers

Use your environment's subagent tool to launch each worker in an isolated context.

If the harness has no subagent tool, check whether the session runs inside an environment with pane support (for example `tmux`, `herdr`, `orca`, `rex`, or `zellij`). If so, open a new pane running a fresh instance of the harness as the worker. Keep the pane open until the ticket is `done`.

If neither a subagent tool nor pane spawning is available, stop and ask the user whether to execute tickets sequentially in the main session or stop.

## Procedure

### 0. Explore and align (read-only)

Do not edit repository files, create `.scratch/` files, or spawn workers during this step.

1. Read the relevant requirements, design docs, project instructions, and existing code.
2. Check git state (`git status --short`, current branch, recent commits) to note any existing uncommitted work or protected paths.
3. Present three items to the user:
   - **Where things stand:** what already exists and what is missing.
   - **Proposed slices:** vertical slices in dependency order. Put shared groundwork first, then the smallest complete end-to-end slice to prove the pattern, then the remaining slices.
   - **Open decisions:** numbered questions covering architecture, dependencies, migrations, edge cases, and scope, with concise options and trade-offs.
4. Stop and wait for the user's decisions.

### 1. Write the spec and tickets

1. Verify that `.scratch/` is git-ignored (`git check-ignore -q .scratch/`). If it is not ignored, add `.scratch/` to `.git/info/exclude` (or to `.gitignore` and commit it first if the user wants it tracked) before writing files there.
2. Create `.scratch/<feature>/spec.md` with:
   - **Goal:** one short paragraph stating the outcome.
   - **Decisions:** every decision agreed with the user. Mark these as binding for all workers.
   - **Order:** the sequence and dependencies of the slices.
   - **Rules for workers:** repository-specific constraints (for example, untracked or sensitive paths not to read, edit, or stage; commit conventions from the repository; prohibited operations such as deploying or touching shared environments).
   - **Out of scope / Open items:** deferred work and unresolved follow-ups.
3. Create one file per slice under `.scratch/<feature>/issues/<NN>-<slug>.md` (for example `01-groundwork.md`). Include:
   - **Metadata:** `Status: ready-for-agent` and `Blocked by: <none or ticket numbers>`.
   - **Context:** pointers to `spec.md`, relevant docs, and key files to read first.
   - **Scope:** concrete deliverables and boundaries for this slice.
   - **Tests:** behaviors and edge cases the worker must cover.
   - **Verify:** exact local lint, build, typecheck, and test commands. Check what each target does. Do not use a target that pushes or deploys.
   - **UI visual proof (when the ticket changes the UI):** require browser verification and before/after screenshots saved under `.scratch/<feature>/artifacts/<issue>/` (git-ignored). Load and follow `web-ui-playwright` and `issue-visual-handoff` when those skills are available.
   - **Handoff:** only after all checks pass, have the worker set `Status: ready-for-review` and report its commits, changed files, results for each command (including failed attempts), visual proof paths (if UI), and uncertainties. If blocked or a check fails, have it pause and report the blocker instead of committing broken code or weakening tests.

### 2. Supervise the ticket loop

Repeat until every ticket in `.scratch/<feature>/issues/` is `done`:

1. Select the next unblocked `ready-for-agent` ticket. Run tickets sequentially by default so each slice builds on reviewed commits. Run independent tickets in parallel only when each worker runs in an isolated `git worktree` (or branched subagent workspace), avoiding obvious conflict hotspots (such as migrations or shared wiring) when practical.
2. Note the target branch and starting commit. Spawn a fresh worker with the spec path, ticket path, and worker rules.
3. Wait for the worker's handoff. A finished turn is not approval. If the worker is blocked, resolve the blocker before proceeding with this ticket.
4. **Review the ticket yourself.** The supervisor owns both review and acceptance. Do not delegate either.
   - Check `git status` and `git log`. Read the full diff from the starting commit, in parts if necessary. A diff summary or a sample of files is not enough.
   - Check the implementation and tests against the ticket's scope, edge cases, binding decisions in `spec.md`, and repository rules.
   - Confirm that each `Verify` command passed for the reviewed revision. Re-run any check with missing or inconclusive evidence. Check the command's own exit status, not that of a filter such as `tail`. If a check passed only on retry, report the original failure and what changed.
   - For UI changes, open the before/after images for the required routes and viewports. Compare layout and data. Check the browser results for interactions that screenshots cannot show.
5. If fixes are needed, send them to the worker and review the changes again. Do not defer a failed acceptance criterion to another ticket.
6. **Integrate before marking done.** Check the result of each step before starting the next. Do not combine integration, status updates and cleanup in one shell command.
   1. Integrate the reviewed commits if the worker used a separate branch. Confirm the changes are on the target branch.
   2. After a merge or rebase, review any conflict resolutions and re-run `Verify` on the integrated result.
   3. In the ticket, record the integrated commit, check results and any screenshot pairs you reviewed. Only then set `Status: done`.
   4. Stop the worker and remove its temporary worktree.

   If integration or verification fails, leave the ticket open. Keep the worker, worktree and logs for follow-up. Do not start dependent tickets. Resolve the failure and repeat the affected review and checks.
7. Give the user a concise checkpoint after groundwork plus the first proving slice, after any ticket with UI changes, whenever a decision or structural concern arises, or every few slices. Include:
   - Commits created (short hash and subject).
   - What changed and which checks passed.
   - Visual proof for UI changes: show the before/after screenshots as images (never commit screenshots or reference them from committed files). If a genuine before screenshot is unavailable, label any reconstructed baseline clearly or explain why screenshots could not be captured.
   - Worker uncertainties, open decisions, or manual actions needed from the user.

### 3. Mid-flight course correction

When your review or user feedback reveals a design change, a layer leak, or a recurring pattern:

1. Pause upcoming feature slices.
2. Discuss the change and options with the user.
3. Record the agreed rule under **Decisions** in `.scratch/<feature>/spec.md` so all subsequent workers follow it.
4. Add targeted refactor or cleanup tickets to `.scratch/<feature>/issues/` with `Blocked by` set appropriately, and run them through the normal ticket loop before resuming feature slices.

If the user asks to rewrite, amend, or rebase git history:

1. Create a local backup branch at `HEAD` first.
2. Perform the rewrite and re-run verification checks.
3. Delete the backup branch only after the user confirms.

### 4. Wrap-up

1. Confirm every ticket in `.scratch/<feature>/issues/` has `Status: done`.
2. Confirm no workers or worker panes remain active.
3. Check `git status` and run the full local verification suite (lint, typecheck, build, tests) without publishing or deploying.
4. Present the final summary:
   - Commits on the branch.
   - Verification commands run and their results.
   - Visual proof for UI changes (representative before/after screenshots shown as images, with routes, viewports, and any limits noted).
   - Open or deferred items from `spec.md`.
   - Optional next steps when relevant (for example `/review-pr`, or an end-to-end check on a test environment).

## Guardrails

- The supervisor never implements feature tickets directly unless the user explicitly approves (for example, when neither subagent tools nor pane spawning is available).
- Never commit anything under `.scratch/`, including specs, tickets, or screenshots.
- Workers never touch secrets, credentials, live clusters, or shared databases; the supervisor handles or proposes those steps only with explicit user confirmation.
- Never push, force-push, open pull requests, or deploy without explicit user confirmation.
- Keep `spec.md` current whenever decisions change so every new worker starts from an accurate source of truth.
