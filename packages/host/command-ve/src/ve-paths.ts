/**
 * Single Source of Truth (SSOT) for all repository-local VE workflow paths
 * consolidated under `.memory/ve/{lessons,drafts,prompts,runs}/`.
 *
 * Non-VE top-level `.memory/` files and directories (`MEMORY.md`, `YYYY-MM-DD.md`,
 * `architecture/`, `TODO/`, `plugins/`) are outside VE ownership and never
 * referenced here.
 *
 * @module @deepseek-ai/dsh-command-ve/ve-paths
 */

import { join } from 'node:path'

/** Path segments for the repository-local VE root directory (`.memory/ve`). */
export const VE_ROOT_SEGMENTS = ['.memory', 've'] as const

/** Path segments for the repository-local VE lessons directory (`.memory/ve/lessons`). */
export const VE_LESSONS_DIR_SEGMENTS = ['.memory', 've', 'lessons'] as const

/** Path segments for Layer 2 role-autonomous lessons directory (`.memory/ve/lessons/roles`). */
export const VE_LESSONS_ROLES_DIR_SEGMENTS = ['.memory', 've', 'lessons', 'roles'] as const

/** Path segments for VE lessons backup history directory (`.memory/ve/lessons/history`). */
export const VE_LESSONS_HISTORY_DIR_SEGMENTS = ['.memory', 've', 'lessons', 'history'] as const

/** Path segments for VE drafts directory (`.memory/ve/drafts`). */
export const VE_DRAFTS_DIR_SEGMENTS = ['.memory', 've', 'drafts'] as const

/** Path segments for frozen VE prompts directory (`.memory/ve/prompts`). */
export const VE_PROMPTS_DIR_SEGMENTS = ['.memory', 've', 'prompts'] as const

/** Path segments for archived VE prompts directory (`.memory/ve/prompts/archive`). */
export const VE_PROMPTS_ARCHIVE_DIR_SEGMENTS = ['.memory', 've', 'prompts', 'archive'] as const

/** Path segments for flat VE runs directory (`.memory/ve/runs`). */
export const VE_RUNS_DIR_SEGMENTS = ['.memory', 've', 'runs'] as const

/**
 * Return the POSIX relative path to the VE lessons directory.
 *
 * @returns Relative path `.memory/ve/lessons`.
 */
export function veLessonsDirRel(): string {
  return '.memory/ve/lessons'
}

/**
 * Return the POSIX relative path to Layer 1 shared repository lessons.
 *
 * @returns Relative path `.memory/ve/lessons/03-lessons.md`.
 */
export function veSharedLessonsRel(): string {
  return '.memory/ve/lessons/03-lessons.md'
}

/**
 * Return the POSIX relative path to Layer 1 shared repository lesson stats.
 *
 * @returns Relative path `.memory/ve/lessons/03-lessons.stats.json`.
 */
export function veSharedLessonsStatsRel(): string {
  return '.memory/ve/lessons/03-lessons.stats.json'
}

/**
 * Return the POSIX relative path to Layer 1 shared repository lessons archive.
 *
 * @returns Relative path `.memory/ve/lessons/ARCHIVE.md`.
 */
export function veSharedLessonsArchiveRel(): string {
  return '.memory/ve/lessons/ARCHIVE.md'
}

/**
 * Return the POSIX relative path to the repository-local global backprop queue.
 *
 * @returns Relative path `.memory/ve/lessons/pending_global_backprop.jsonl`.
 */
export function vePendingProposalsRel(): string {
  return '.memory/ve/lessons/pending_global_backprop.jsonl'
}

/**
 * Return the POSIX relative path to the VE lessons pre-write backup history directory.
 *
 * @returns Relative path `.memory/ve/lessons/history`.
 */
export function veLessonsHistoryDirRel(): string {
  return '.memory/ve/lessons/history'
}

/**
 * Return the POSIX relative path to a role's Layer 2 lessons directory.
 *
 * @param role - Role directory name (`foreman`, `audit-lead`, or `impl-lead`).
 * @returns Relative path `.memory/ve/lessons/roles/<role>`.
 */
export function veRoleLessonsDirRel(role: string): string {
  return `.memory/ve/lessons/roles/${role}`
}

/**
 * Return the POSIX relative path to a role's Layer 2 `lessons.md`.
 *
 * @param role - Role directory name (`foreman`, `audit-lead`, or `impl-lead`).
 * @returns Relative path `.memory/ve/lessons/roles/<role>/lessons.md`.
 */
export function veRoleLessonsRel(role: string): string {
  return `.memory/ve/lessons/roles/${role}/lessons.md`
}

/**
 * Return the POSIX relative path to a role's Layer 2 `ARCHIVE.md`.
 *
 * @param role - Role directory name (`foreman`, `audit-lead`, or `impl-lead`).
 * @returns Relative path `.memory/ve/lessons/roles/<role>/ARCHIVE.md`.
 */
export function veRoleArchiveRel(role: string): string {
  return `.memory/ve/lessons/roles/${role}/ARCHIVE.md`
}

/**
 * Return the POSIX relative lock base path for Layer 2 role lessons mutations.
 * (`withFileLock` materializes `${path}.lock` on disk.)
 *
 * @returns Relative path `.memory/ve/lessons/.ve-role-lessons`.
 */
export function veRoleLessonsLockRel(): string {
  return '.memory/ve/lessons/.ve-role-lessons'
}

/**
 * Return the POSIX relative lock base path for repository proposal queue mutations.
 * (`withFileLock` materializes `${path}.lock` on disk.)
 *
 * @returns Relative path `.memory/ve/lessons/.ve-queue`.
 */
export function veQueueLockRel(): string {
  return '.memory/ve/lessons/.ve-queue'
}

/**
 * Return the POSIX relative path to the VE drafts root directory.
 *
 * @returns Relative path `.memory/ve/drafts`.
 */
export function veDraftsDirRel(): string {
  return '.memory/ve/drafts'
}

/**
 * Return the POSIX relative path to a draft directory.
 *
 * @param draftId - Draft identifier.
 * @returns Relative path `.memory/ve/drafts/<draftId>`.
 */
export function veDraftDirRel(draftId: string): string {
  return `.memory/ve/drafts/${draftId}`
}

/**
 * Return the POSIX relative path to a draft's `state.json`.
 *
 * @param draftId - Draft identifier.
 * @returns Relative path `.memory/ve/drafts/<draftId>/state.json`.
 */
export function veDraftStateRel(draftId: string): string {
  return `.memory/ve/drafts/${draftId}/state.json`
}

/**
 * Return the POSIX relative path to a draft's `decisions.jsonl`.
 *
 * @param draftId - Draft identifier.
 * @returns Relative path `.memory/ve/drafts/<draftId>/decisions.jsonl`.
 */
export function veDraftDecisionsRel(draftId: string): string {
  return `.memory/ve/drafts/${draftId}/decisions.jsonl`
}

/**
 * Return the POSIX relative path to a draft's `reviews` directory.
 *
 * @param draftId - Draft identifier.
 * @returns Relative path `.memory/ve/drafts/<draftId>/reviews`.
 */
export function veDraftReviewsDirRel(draftId: string): string {
  return `.memory/ve/drafts/${draftId}/reviews`
}

/**
 * Return the POSIX relative path to the frozen VE prompts directory.
 *
 * @returns Relative path `.memory/ve/prompts`.
 */
export function vePromptsDirRel(): string {
  return '.memory/ve/prompts'
}

/**
 * Return the POSIX relative path to a frozen prompt export.
 *
 * @param draftId - Draft identifier.
 * @returns Relative path `.memory/ve/prompts/<draftId>.md`.
 */
export function veFrozenPromptRel(draftId: string): string {
  return `.memory/ve/prompts/${draftId}.md`
}

/**
 * Return the POSIX relative path to the archived VE prompts directory.
 *
 * @returns Relative path `.memory/ve/prompts/archive`.
 */
export function vePromptsArchiveDirRel(): string {
  return '.memory/ve/prompts/archive'
}

/**
 * Return the POSIX relative path to an archived prompt export file.
 *
 * @param filename - Archived filename (e.g. `<draftId>.md`).
 * @returns Relative path `.memory/ve/prompts/archive/<filename>`.
 */
export function veArchivedPromptRel(filename: string): string {
  return `.memory/ve/prompts/archive/${filename}`
}

/**
 * Return the POSIX relative path to the flat VE runs directory.
 *
 * @returns Relative path `.memory/ve/runs`.
 */
export function veRunsDirRel(): string {
  return '.memory/ve/runs'
}

/**
 * Return the POSIX relative path to the VE runs index file.
 *
 * @returns Relative path `.memory/ve/runs/INDEX.md`.
 */
export function veRunsIndexRel(): string {
  return '.memory/ve/runs/INDEX.md'
}

/**
 * Return the POSIX relative path to a single flat run directory.
 *
 * @param runId - Run identifier.
 * @returns Relative path `.memory/ve/runs/<runId>`.
 */
export function veRunDirRel(runId: string): string {
  return `.memory/ve/runs/${runId}`
}

/**
 * Return the POSIX relative path to a run's `manifest.json`.
 *
 * @param runId - Run identifier.
 * @returns Relative path `.memory/ve/runs/<runId>/manifest.json`.
 */
export function veRunManifestRel(runId: string): string {
  return `.memory/ve/runs/${runId}/manifest.json`
}

/**
 * Return the POSIX relative path to a report or artifact file inside a run directory.
 *
 * @param runId - Run identifier.
 * @param filename - Filename inside the run directory.
 * @returns Relative path `.memory/ve/runs/<runId>/<filename>`.
 */
export function veRunReportRel(runId: string, filename: string): string {
  return `.memory/ve/runs/${runId}/${filename}`
}

/**
 * Resolve a repository-local VE path under `repoRoot`.
 *
 * @param repoRoot - Absolute repository root path.
 * @param segments - Relative path segments (each segment may contain `/` or be a single segment).
 * @returns Joined filesystem path under `repoRoot`.
 */
export function resolveVePath(repoRoot: string, ...segments: readonly string[]): string {
  return join(repoRoot, ...segments)
}
