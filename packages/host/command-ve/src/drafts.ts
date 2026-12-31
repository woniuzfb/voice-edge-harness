/**
 * Durable foreman draft lifecycle manager supporting immutable versions,
 * manual-edit ingestion, orthogonal `basis_status` + `basis_override_ack`,
 * single/loop external audit prompt generation, `PROMPT_HASH_MISMATCH` rejection,
 * `FROZEN -> SUPERSEDED` archival derivation, and 7-gate freezing.
 *
 * @module @deepseek-ai/dsh-command-ve/drafts
 */

import { existsSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { getVehHome } from '@deepseek-ai/dsh-veh-home'
import { DEFAULT_AUDIT_MAX_ROUNDS, isSafeDraftId } from './cli.ts'
import { formatNextExecutableCommands } from './next-commands.ts'
import { sha256Hex } from './path-safety.ts'
import {
  buildCodeCorrectnessOverTestsRedline,
  buildEngineeringAssumptionRedline,
} from './review-protocol-ssot.ts'
import {
  isPlainRecord,
  isStringRecord,
  parseJsonSafe,
  validateDraftState,
  validateExternalReviewBatches,
  validateExternalReviewRecord,
  type ValidationResult,
} from './schemas.ts'
import {
  formatLayer2BudgetWarning,
  formatRoleLessonsSection,
  inspectRepoLessonsHealth,
  loadBundledSeed,
  readRoleLessons,
  tryEnsureRepoRoleLessons,
  type Layer2RoleLessonsHealth,
} from './seeds.ts'
import {
  resolveVePath,
  VE_DRAFTS_DIR_SEGMENTS,
  veArchivedPromptRel,
  veDraftDecisionsRel,
  veDraftDirRel,
  veDraftReviewsDirRel,
  veDraftStateRel,
  veFrozenPromptRel,
} from './ve-paths.ts'
import type {
  BasisStatus,
  CloseDraftResult,
  DraftAuditResult,
  DraftFreezeResult,
  DraftGateCheckOptions,
  DraftGateCheckResult,
  DraftResumeResult,
  DraftState,
  DraftStatus,
  ExternalReviewRecord,
  FreezeGateResult,
  FrozenDraftForRunResult,
  RoleLessonsReadResult,
  UnresolvedPlaceholderHit,
} from './types.ts'

export { validateExternalReviewRecord } from './schemas.ts'
export type { CloseDraftResult } from './types.ts'

const MUTABLE_DRAFT_STATUSES: ReadonlySet<DraftStatus> = new Set([
  'DRAFTING',
  'WAITING_USER',
  'EXTERNAL_REVIEW',
  'READY_TO_FREEZE',
])

/** Mandatory top-of-file warning banner injected into every foreman draft version. */
export const DRAFT_ONLY_HEADER = '⛔ [DRAFT_ONLY / NOT_FROZEN] 此文件为包工头起草中的不可变草稿，严禁直接作为 Team Lead 执行 Prompt；请通过 /ve freeze 定稿导出。'

const DRAFT_ONLY_LINE_PATTERN = /^[ \t]*⛔\s*\[DRAFT_ONLY\s*\/\s*NOT_FROZEN\].*$/u
const DRAFT_ONLY_TOP_PATTERN = /^[ \t]*⛔\s*\[DRAFT_ONLY\s*\/\s*NOT_FROZEN\]/u
const DRAFT_TITLE_LINE_PATTERN = /^[ \t]*#\s+Draft:.*$/u
const COPY_PASTE_CORE_PATTERNS = [
  '(?:可)?直接复制使用(?:的)?(?:[ \\t]*Prompt)?',
  '可复制使用(?:的)?(?:[ \\t]*Prompt)?',
  'Direct\\s+Copy-?Paste(?:\\s+Prompt)?',
  'Ready\\s+to\\s+Copy(?:\\s+Prompt)?',
].join('|')
const COPY_PASTE_HEADING_PATTERN = new RegExp(COPY_PASTE_CORE_PATTERNS, 'giu')
const COPY_PASTE_HEADING_TEST_PATTERN = new RegExp(COPY_PASTE_CORE_PATTERNS, 'iu')
const COPY_PASTE_STANDALONE_PATTERN = new RegExp(`^(?:${COPY_PASTE_CORE_PATTERNS})$`, 'iu')
const SINGLE_LINE_ATX_HEADING_PATTERN = /^(#{1,6}[ \t]+)(.*)$/u
const BLOCKQUOTE_LINE_PATTERN = /^([ \t]*>(?:[ \t]*>)*[ \t]*)(.*)$/u
const BLANK_LINE_PATTERN = /^[ \t]*$/u
const STANDALONE_HR_PATTERN = /^[ \t]*---[ \t]*$/u
const CONTRACT_SECTION_HEADING_PATTERN = /^##[ \t]+一、Team Lead 执行任务契约[ \t]*$/u
const SUMMARY_SECTION_HEADING_PATTERN = /^##[ \t]+二、本版 Prompt 设计要点摘要(?:[（(][^\r\n]*[）)])?[ \t]*$/u
const TOP_LEVEL_ATX_HEADING_PATTERN = /^#{1,6}[ \t]+/u
const FROZEN_PROOF_BEGIN_MARKER = '<!-- VE_FROZEN_PROOF:BEGIN -->'
const FROZEN_PROOF_END_MARKER = '<!-- VE_FROZEN_PROOF:END -->'
const FROZEN_PROOF_MARKER_PATTERN = /<!-- VE_FROZEN_PROOF:(?:BEGIN|END) -->/gu
const FROZEN_PROOF_TOP_CAPTURE_PATTERN = new RegExp(
  [
    '^<!-- VE_FROZEN_PROOF:BEGIN -->\\r?\\n',
    '([\\s\\S]*?)\\r?\\n<!-- VE_FROZEN_PROOF:END -->(?:\\r?\\n\\r?\\n|\\r?\\n)?',
  ].join(''),
  'u',
)
const CLOSE_FENCE_PATTERN = /^\s*(`{3,})\s*$/u
const OPEN_FENCE_PATTERN = /^\s*(`{3,})[ \t]*([^\s`]*)[^`]*$/u
const STRUCTURED_HEADING_PATTERNS: readonly RegExp[] = [
  /^\s*#{1,6}\s+(.+?)\s*#*\s*$/u,
  /^\s*\d+[.)]\s+\*\*(.+?)\*\*/u,
  /^\s*\d+[.)]\s+([^：\n:*`]{1,32})[：:]/u,
  /^\s*[-*+]\s+\*\*(.+?)\*\*/u,
]
const NON_GOAL_PATTERN = /(?:非目标|Non[\s-]?Goals?)/giu

const SHA256_PATTERN = /^[a-f0-9]{64}$/u
const CM_OPEN_BACKTICK_FENCE_PATTERN = /^ {0,3}(`{3,})([^`]*)$/u
const CM_CLOSE_BACKTICK_FENCE_PATTERN = /^ {0,3}(`{3,})[ \t]*$/u
const CM_OPEN_TILDE_FENCE_PATTERN = /^ {0,3}(~{3,})(.*)$/u
const CM_CLOSE_TILDE_FENCE_PATTERN = /^ {0,3}(~{3,})[ \t]*$/u
const INLINE_CODE_ANGLE_TOKEN_PATTERN = /<[^<>\n]{1,80}>/gu
const PROSE_ANGLE_TOKEN_PATTERN = /<[a-zA-Z0-9_\u4e00-\u9fa5][^<>\n]{0,120}>/gu
const CJK_CHAR_PATTERN = /[\u4e00-\u9fa5]/u
const EXPLICIT_PLACEHOLDER_PATTERN = new RegExp(
  '^<(?:(?:placeholder|todo|tbd|replace[_ -]?me|fill[_ -]?in|insert[_ -]?here'
  + '|your[_ -][^<>\\n]{1,40})(?:[\\s:_-][^<>\\n]{0,40})?)>$',
  'iu',
)
const TEMPLATE_L_XXX_PATTERN = /\bL-xxx\b/iu
const TEMPLATE_RANGE_OR_ENUM_PATTERN = /(?:\b[a-zA-Z0-9_]+\.\.[a-zA-Z0-9_]+\b|[ \t]+\/[ \t]+)/u
const TEMPLATE_SHA256_SLOT_PATTERN = /^<sha256>$/iu
const SAFE_HTML_TAG_PATTERN = new RegExp(
  '^<(?:br|hr|sub|sup|details|summary|span|div|code|pre|a|img|p|ul|ol|li'
  + '|table|thead|tbody|tr|th|td|em|strong|del|s|kbd|mark|blockquote|b|i|u'
  + '|section|header|footer|nav|main|article|aside|form|label|input|button|select|option|textarea)'
  + '(?:\\s[^<>\\n]*)?\\/?>$',
  'iu',
)
const AUTOLINK_PATTERN = /^<(?:https?:\/\/[^\s<>]+|mailto:[^\s<>]+|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})>$/u
const GENERIC_PRECEDING_CHAR_PATTERN = /[a-zA-Z0-9_$]/u
const GENERIC_ASCII_INNER_PATTERN = /^[a-zA-Z0-9_$,\s.?|&[\]():=>'"-]+$/u
const COMPARISON_PRECEDING_CHAR_PATTERN = /[a-zA-Z0-9_$\])]/u
const COMPARISON_FOLLOWING_PATTERN = /^(?:=\s*)?-?\d/u
const COMPARISON_INNER_PATTERN = /^-?\d+(?:\.\d+)?[^\n]*\s[^\n]*[a-zA-Z0-9_$\])]$/u
const COMPARISON_PLACEHOLDER_KEYWORD_PATTERN = /待定|未定|填写|补充|核实|替换|占位|\b(?:placeholder|todo|tbd)\b/iu
const RUNTIME_PROTOCOL_TOKENS: ReadonlySet<string> = new Set([
  'run_id',
  'scope',
  'k',
  'a_attempt_id',
  'b_attempt_id',
  'rand4',
  'file',
  'draft_id',
  'attempt_id',
  'review_id',
  'task_slug',
  'draft_dir',
  'YYYY-MM-DD',
  'YYYYMMDD_HHMMSS',
])

const REQUIRED_SECTIONS: readonly { readonly label: string; readonly matches: (heading: string) => boolean }[] = [
  {
    label: '目标 / Goals',
    matches: heading => /(?:目标|Goals?)/iu.test(heading.replace(NON_GOAL_PATTERN, '')),
  },
  {
    label: '非目标 / Non-Goals',
    matches: heading => /(?:非目标|Non[\s-]?Goals?)/iu.test(heading),
  },
  {
    label: '白名单 / Whitelist',
    matches: heading => /(?:白名单|Whitelist|Write\s*Scope)/iu.test(heading),
  },
  {
    label: 'Oracle',
    matches: heading => /Oracle/iu.test(heading),
  },
  {
    label: 'DoD / 验收',
    matches: heading => /(?:DoD|验收|Definition\s+of\s+Done)/iu.test(heading),
  },
]

/** Structured fields rendered into the top-of-file `FROZEN_PROOF` metadata block. */
export interface FrozenProofFields {
  /** Source foreman draft identifier. */
  readonly draftId: string
  /** Snake-case task slug. */
  readonly taskSlug: string
  /** Repo-relative frozen export path (`.memory/ve/prompts/<draft_id>.md`). */
  readonly finalPromptPath: string
  /** SHA-256 hash of the canonical prompt body (excluding the proof block). */
  readonly finalPromptSha256: string
  /** ISO-8601 UTC freeze timestamp. */
  readonly frozenAt: string
}

interface IndexedLine {
  readonly start: number
  readonly end: number
  readonly nextStart: number
  readonly text: string
  readonly eol: string
}

function splitLinesWithOffsets(content: string): IndexedLine[] {
  const lines: IndexedLine[] = []
  let offset = 0
  while (offset < content.length) {
    const lfIdx = content.indexOf('\n', offset)
    const hasLf = lfIdx !== -1
    const rawEnd = hasLf ? lfIdx : content.length
    const hasCr = rawEnd > offset && content.charCodeAt(rawEnd - 1) === 13
    const end = hasCr ? rawEnd - 1 : rawEnd
    const nextStart = hasLf ? lfIdx + 1 : content.length
    lines.push({
      start: offset,
      end,
      nextStart,
      text: content.slice(offset, end),
      eol: content.slice(end, nextStart),
    })
    offset = nextStart
  }
  return lines
}

function scanOutermostLines(
  lines: readonly IndexedLine[],
  visitor: (line: IndexedLine, index: number) => boolean | void,
): void {
  let activeFenceLen: number | null = null
  for (const [i, line] of lines.entries()) {
    if (activeFenceLen !== null) {
      const closeTicks = CLOSE_FENCE_PATTERN.exec(line.text)?.[1]
      if (closeTicks !== undefined && closeTicks.length >= activeFenceLen) {
        activeFenceLen = null
      }
      continue
    }
    const openTicks = OPEN_FENCE_PATTERN.exec(line.text)?.[1]
    if (openTicks !== undefined) {
      activeFenceLen = openTicks.length
      continue
    }
    if (visitor(line, i) === true) {
      return
    }
  }
}

function matchStandaloneBlockquoteCopyPasteHeader(line: string): string | null {
  const quoteMatch = BLOCKQUOTE_LINE_PATTERN.exec(line)
  if (quoteMatch === null) return null
  const prefix = String(quoteMatch[1])
  const body = String(quoteMatch[2]).trim()
  const unwrapped = body.replace(/^(?:\*\*|__)(.*)(?:\*\*|__)$/u, '$1').trim()
  return COPY_PASTE_STANDALONE_PATTERN.test(unwrapped) ? prefix : null
}

interface CopyPasteHeaderHit {
  readonly line: number
  readonly text: string
}

function findTopLevelCopyPasteHeaders(content: string): readonly CopyPasteHeaderHit[] {
  const lines = splitLinesWithOffsets(content)
  const hits: CopyPasteHeaderHit[] = []
  scanOutermostLines(lines, (line, idx) => {
    const atxMatch = SINGLE_LINE_ATX_HEADING_PATTERN.exec(line.text)
    if (atxMatch !== null && COPY_PASTE_HEADING_TEST_PATTERN.test(String(atxMatch[2]))) {
      hits.push({ line: idx + 1, text: line.text.trim() })
      return
    }
    if (matchStandaloneBlockquoteCopyPasteHeader(line.text) !== null) {
      hits.push({ line: idx + 1, text: line.text.trim() })
    }
  })
  return hits
}

interface LineSegment {
  readonly kind: 'text' | 'code'
  readonly text: string
  readonly start: number
  readonly rawStart: number
  readonly rawEnd: number
}

function splitInlineCodeSegments(line: string): LineSegment[] {
  const segments: LineSegment[] = []
  let textStart = 0
  let i = 0
  while (i < line.length) {
    if (line[i] !== '`') {
      i += 1
      continue
    }
    const tickStart = i
    while (i < line.length && line[i] === '`') {
      i += 1
    }
    const tickLen = i - tickStart

    let search = i
    let closeStart = -1
    while (search < line.length) {
      if (line[search] !== '`') {
        search += 1
        continue
      }
      const runStart = search
      while (search < line.length && line[search] === '`') {
        search += 1
      }
      if (search - runStart === tickLen) {
        closeStart = runStart
        break
      }
    }

    if (closeStart !== -1) {
      if (tickStart > textStart) {
        segments.push({
          kind: 'text',
          text: line.slice(textStart, tickStart),
          start: textStart,
          rawStart: textStart,
          rawEnd: tickStart,
        })
      }
      segments.push({
        kind: 'code',
        text: line.slice(i, closeStart),
        start: i,
        rawStart: tickStart,
        rawEnd: closeStart + tickLen,
      })
      i = closeStart + tickLen
      textStart = i
    }
  }
  if (textStart < line.length) {
    segments.push({
      kind: 'text',
      text: line.slice(textStart),
      start: textStart,
      rawStart: textStart,
      rawEnd: line.length,
    })
  }
  return segments
}

function isTemplateAsciiSlotPlaceholder(token: string): boolean {
  return (
    TEMPLATE_L_XXX_PATTERN.test(token)
    || TEMPLATE_RANGE_OR_ENUM_PATTERN.test(token)
    || TEMPLATE_SHA256_SLOT_PATTERN.test(token)
  )
}

function findLegacyContractShellFenceLines(lines: readonly IndexedLine[]): ReadonlySet<number> {
  let summaryHeadingIndex = -1
  scanOutermostLines(lines, (line, idx) => {
    if (SUMMARY_SECTION_HEADING_PATTERN.test(line.text)) {
      summaryHeadingIndex = idx
    } else if (summaryHeadingIndex !== -1 && TOP_LEVEL_ATX_HEADING_PATTERN.test(line.text)) {
      summaryHeadingIndex = -1
    }
  })

  let bodyEndIndex = lines.length
  if (summaryHeadingIndex !== -1) {
    bodyEndIndex = summaryHeadingIndex
    while (bodyEndIndex > 0) {
      const prev = lines[bodyEndIndex - 1]
      if (prev === undefined || !BLANK_LINE_PATTERN.test(prev.text)) break
      bodyEndIndex -= 1
    }
    const sepLine = bodyEndIndex > 0 ? lines[bodyEndIndex - 1] : undefined
    if (sepLine !== undefined && STANDALONE_HR_PATTERN.test(sepLine.text)) {
      bodyEndIndex -= 1
      while (bodyEndIndex > 0) {
        const prev = lines[bodyEndIndex - 1]
        if (prev === undefined || !BLANK_LINE_PATTERN.test(prev.text)) break
        bodyEndIndex -= 1
      }
    }
  }

  const bodyLines = lines.slice(0, bodyEndIndex)
  let anchorIndex = -1
  let anchorCount = 0
  scanOutermostLines(bodyLines, (line, idx) => {
    if (CONTRACT_SECTION_HEADING_PATTERN.test(line.text)) {
      anchorIndex = idx
      anchorCount += 1
      if (anchorCount > 1) {
        return true
      }
    }
  })
  if (anchorCount !== 1) {
    return new Set()
  }

  let openIndex = anchorIndex + 1
  let openLine = bodyLines[openIndex]
  while (openLine !== undefined && BLANK_LINE_PATTERN.test(openLine.text)) {
    openIndex += 1
    openLine = bodyLines[openIndex]
  }
  if (openLine === undefined) {
    return new Set()
  }

  const openMatch = OPEN_FENCE_PATTERN.exec(openLine.text)
  if (openMatch === null) {
    return new Set()
  }
  const fenceLen = String(openMatch[1]).length
  const lang = String(openMatch[2]).trim().toLowerCase()
  if (lang !== 'markdown' && lang !== 'md') {
    return new Set()
  }

  let closeIndex = -1
  for (const [i, closeLine] of bodyLines.entries()) {
    if (i <= openIndex) continue
    const closeTicks = CLOSE_FENCE_PATTERN.exec(closeLine.text)?.[1]
    if (closeTicks !== undefined && closeTicks.length >= fenceLen) {
      closeIndex = i
      break
    }
  }
  if (closeIndex === -1) {
    return new Set()
  }

  for (let i = closeIndex + 1; i < bodyLines.length; i += 1) {
    const trailingLine = bodyLines[i]
    if (trailingLine !== undefined && !BLANK_LINE_PATTERN.test(trailingLine.text)) {
      return new Set()
    }
  }

  return new Set([openIndex, closeIndex])
}

/**
 * Deterministically locate unresolved `<...>` placeholders in a foreman draft while
 * preserving exact 1-based original line numbers.
 *
 * - Skips only the two opening/closing fence lines of a legacy `## 一、Team Lead 执行任务契约`
 *   markdown shell (including drafts with trailing `## 二、本版 Prompt 设计要点摘要`).
 * - Skips CommonMark §4.5 fenced code blocks (0-3 leading spaces, backtick or tilde >= 3).
 * - Inside inline code spans: allows technical/protocol ASCII angle tokens by default, but
 *   fail-closed rejects any CJK `<...>`, explicit English placeholders (`TODO`/`TBD`/`placeholder`/etc.),
 *   and template ASCII slot patterns (`L-xxx`, `00..04` / spaced `/` option enums, `<sha256>`).
 * - In plain prose: allows backslash-escaped `\<...>` (odd preceding backslashes), safe HTML5 tags,
 *   Markdown autolinks, pure ASCII generics preceded by an identifier character, strict bilateral
 *   spaceless numeric comparisons (e.g. `x<10 且 y>5`), and VE runtime protocol variables; rejects
 *   all other `<...>` tokens. Unclosed fences fail closed and are scanned as prose.
 *
 * @param content - Raw draft markdown content.
 * @returns Ordered list of unresolved placeholder hits with 1-based line numbers.
 */
export function findUnresolvedPlaceholders(content: string): readonly UnresolvedPlaceholderHit[] {
  const lines = splitLinesWithOffsets(content)
  const legacyShellFenceLines = findLegacyContractShellFenceLines(lines)
  const closedFenceLines = collectClosedFenceLineIndices(lines, legacyShellFenceLines)
  const hits: UnresolvedPlaceholderHit[] = []

  for (const [lineIdx, line] of lines.entries()) {
    if (legacyShellFenceLines.has(lineIdx) || closedFenceLines.has(lineIdx)) {
      continue
    }

    const text = line.text
    const context = text.trim().slice(0, 120)
    const segments = splitInlineCodeSegments(text)
    const lineHits: { readonly pos: number; readonly hit: UnresolvedPlaceholderHit }[] = []
    const proseParts: string[] = []

    for (const segment of segments) {
      if (segment.kind === 'code') {
        if (segment.text.includes('<') || segment.text.includes('>')) {
          for (const match of segment.text.matchAll(INLINE_CODE_ANGLE_TOKEN_PATTERN)) {
            const token = match[0]
            if (
              CJK_CHAR_PATTERN.test(token)
              || EXPLICIT_PLACEHOLDER_PATTERN.test(token)
              || isTemplateAsciiSlotPlaceholder(token)
            ) {
              lineHits.push({
                pos: segment.start + match.index,
                hit: { line: lineIdx + 1, token, context },
              })
            }
          }
          proseParts.push(' '.repeat(segment.rawEnd - segment.rawStart))
        } else {
          proseParts.push(text.slice(segment.rawStart, segment.rawEnd))
        }
        continue
      }

      proseParts.push(segment.text)
    }

    const proseLine = proseParts.join('')
    for (const match of proseLine.matchAll(PROSE_ANGLE_TOKEN_PATTERN)) {
      const token = match[0]
      const absStart = match.index
      const inner = token.slice(1, -1)

      let backslashCount = 0
      for (let cursor = absStart - 1; cursor >= 0 && proseLine[cursor] === '\\'; cursor -= 1) {
        backslashCount += 1
      }
      if (backslashCount % 2 === 1) continue

      if (SAFE_HTML_TAG_PATTERN.test(token)) continue
      if (AUTOLINK_PATTERN.test(token)) continue
      if (RUNTIME_PROTOCOL_TOKENS.has(inner)) continue

      const prevChar = absStart > 0 ? proseLine[absStart - 1] : undefined
      if (
        prevChar !== undefined
        && GENERIC_PRECEDING_CHAR_PATTERN.test(prevChar)
        && GENERIC_ASCII_INNER_PATTERN.test(inner)
        && !COMPARISON_PLACEHOLDER_KEYWORD_PATTERN.test(inner)
        && !EXPLICIT_PLACEHOLDER_PATTERN.test(token)
        && !isTemplateAsciiSlotPlaceholder(token)
      ) {
        continue
      }

      const afterToken = proseLine.slice(absStart + token.length)
      if (
        prevChar !== undefined
        && COMPARISON_PRECEDING_CHAR_PATTERN.test(prevChar)
        && COMPARISON_FOLLOWING_PATTERN.test(afterToken)
        && COMPARISON_INNER_PATTERN.test(inner)
        && !COMPARISON_PLACEHOLDER_KEYWORD_PATTERN.test(inner)
        && !EXPLICIT_PLACEHOLDER_PATTERN.test(token)
        && !isTemplateAsciiSlotPlaceholder(token)
      ) {
        continue
      }

      lineHits.push({
        pos: absStart,
        hit: { line: lineIdx + 1, token, context },
      })
    }

    if (lineHits.length > 1) {
      lineHits.sort((a, b) => a.pos - b.pos)
    }
    for (const entry of lineHits) {
      hits.push(entry.hit)
    }
  }

  return hits
}

/**
 * Collect line indices belonging to properly closed CommonMark §4.5 fenced code blocks
 * (0-3 leading spaces, matching backtick or tilde fence of length >= 3).
 *
 * Fail-Closed: if an opening fence reaches EOF without a matching closing fence, neither
 * the opening fence nor any subsequent lines are exempted (all remaining lines are scanned as prose).
 */
function collectClosedFenceLineIndices(
  lines: readonly IndexedLine[],
  ignoredLineIndices?: ReadonlySet<number>,
): ReadonlySet<number> {
  const closedLines = new Set<number>()
  let i = 0
  while (i < lines.length) {
    if (ignoredLineIndices?.has(i)) {
      i += 1
      continue
    }
    const line = lines[i]
    if (line === undefined) break
    const openBacktick = CM_OPEN_BACKTICK_FENCE_PATTERN.exec(line.text)?.[1]
    const openTilde = openBacktick === undefined ? CM_OPEN_TILDE_FENCE_PATTERN.exec(line.text)?.[1] : undefined
    const fenceChar: '`' | '~' | null = openBacktick !== undefined ? '`' : openTilde !== undefined ? '~' : null
    const fenceLen = openBacktick?.length ?? openTilde?.length ?? 0

    if (fenceChar === null) {
      i += 1
      continue
    }

    const closePattern = fenceChar === '`' ? CM_CLOSE_BACKTICK_FENCE_PATTERN : CM_CLOSE_TILDE_FENCE_PATTERN
    let closeIdx = -1
    for (let j = i + 1; j < lines.length; j += 1) {
      if (ignoredLineIndices?.has(j)) {
        continue
      }
      const candidate = lines[j]
      if (candidate === undefined) break
      const closeRun = closePattern.exec(candidate.text)?.[1]
      if (closeRun !== undefined && closeRun.length >= fenceLen) {
        closeIdx = j
        break
      }
    }

    if (closeIdx === -1) {
      // Unclosed fence: Fail-Closed fallback — this line and all subsequent lines are scanned as prose.
      break
    }

    for (let k = i; k <= closeIdx; k += 1) {
      closedLines.add(k)
    }
    i = closeIdx + 1
  }
  return closedLines
}

function hasTopLevelAtxHeading(content: string): boolean {
  const lines = splitLinesWithOffsets(content)
  const closedFenceLines = collectClosedFenceLineIndices(lines)
  for (const [idx, line] of lines.entries()) {
    if (closedFenceLines.has(idx)) continue
    if (TOP_LEVEL_ATX_HEADING_PATTERN.test(line.text)) {
      return true
    }
  }
  return false
}

/** One forbidden `VE_FROZEN_PROOF` marker hit located in non-code prose. */
export interface ForbiddenFrozenProofMarkerHit {
  /** 1-based line number within the scanned content. */
  readonly line: number
  /** Matched marker literal (`<!-- VE_FROZEN_PROOF:BEGIN -->` or `<!-- VE_FROZEN_PROOF:END -->`). */
  readonly marker: string
}

/**
 * Detect forbidden `<!-- VE_FROZEN_PROOF:BEGIN -->` and `<!-- VE_FROZEN_PROOF:END -->`
 * markers in non-code prose while skipping properly closed CommonMark §4.5 fenced code blocks
 * and inline backtick code spans.
 *
 * Fail-Closed: unclosed fences do not grant code-block exemption and fall back to prose scanning.
 *
 * @param content - Markdown body to inspect.
 * @returns Ordered list of forbidden marker hits with 1-based line numbers.
 */
export function findForbiddenFrozenProofMarkers(content: string): readonly ForbiddenFrozenProofMarkerHit[] {
  const lines = splitLinesWithOffsets(content)
  const closedFenceLines = collectClosedFenceLineIndices(lines)
  const hits: ForbiddenFrozenProofMarkerHit[] = []

  for (const [lineIdx, line] of lines.entries()) {
    if (closedFenceLines.has(lineIdx)) {
      continue
    }
    const segments = splitInlineCodeSegments(line.text)
    for (const segment of segments) {
      if (segment.kind !== 'text') continue
      for (const match of segment.text.matchAll(FROZEN_PROOF_MARKER_PATTERN)) {
        hits.push({ line: lineIdx + 1, marker: match[0] })
      }
    }
  }

  return hits
}

/** Result of validating the trailing design summary outside a frozen export fence. */
export type FrozenSummaryTailValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

/**
 * Validate a frozen export's trailing design summary section Fail-Closed:
 * 1. Must be non-empty after trimming.
 * 2. Must not contain raw `<!-- VE_FROZEN_PROOF:BEGIN -->` or `<!-- VE_FROZEN_PROOF:END -->` substrings.
 * 3. Must not contain top-level ATX headings outside properly closed CommonMark §4.5 code fences
 *    (unclosed fences fall back to prose scanning).
 *
 * @param summaryBody - Verbatim design summary body text.
 * @returns Validation outcome with failure reason when invalid.
 */
export function validateFrozenSummaryTail(summaryBody: string): FrozenSummaryTailValidationResult {
  if (summaryBody.trim().length === 0) {
    return { ok: false, reason: 'Design summary tail must not be empty.' }
  }
  if (
    summaryBody.includes(FROZEN_PROOF_BEGIN_MARKER)
    || summaryBody.includes(FROZEN_PROOF_END_MARKER)
  ) {
    return { ok: false, reason: 'Design summary tail must not contain VE_FROZEN_PROOF markers.' }
  }
  if (hasTopLevelAtxHeading(summaryBody)) {
    return { ok: false, reason: 'Design summary tail must not contain top-level ATX headings.' }
  }
  return { ok: true }
}

/**
 * Normalize raw draft content by idempotently ensuring a top `DRAFT_ONLY` warning banner
 * and deterministically rewriting top-level copy-paste ATX headings and standalone blockquote
 * copy-paste headers outside fenced code blocks.
 *
 * @param rawContent - Raw draft markdown content.
 * @returns Normalized draft markdown content.
 */
export function normalizeDraftContent(rawContent: string): string {
  const trimmedTop = rawContent.replace(/^\uFEFF/u, '').replace(/^(?:[ \t]*\r?\n)*/u, '')
  const withHeader = DRAFT_ONLY_TOP_PATTERN.test(trimmedTop)
    ? trimmedTop.replace(/^[ \t]+/u, '')
    : `${DRAFT_ONLY_HEADER}\n\n${trimmedTop}`
  const lines = splitLinesWithOffsets(withHeader)
  const rewrites = new Map<number, string>()
  scanOutermostLines(lines, (line, idx) => {
    const atxMatch = SINGLE_LINE_ATX_HEADING_PATTERN.exec(line.text)
    if (atxMatch !== null) {
      const rewritten = `${String(atxMatch[1])}${String(atxMatch[2]).replace(COPY_PASTE_HEADING_PATTERN, 'Team Lead 执行任务契约')}`
      if (rewritten !== line.text) {
        rewrites.set(idx, rewritten)
      }
      return
    }
    const quotePrefix = matchStandaloneBlockquoteCopyPasteHeader(line.text)
    if (quotePrefix !== null) {
      rewrites.set(idx, `${quotePrefix}Team Lead 执行任务契约`)
    }
  })
  return lines.map((line, idx) => `${rewrites.get(idx) ?? line.text}${line.eol}`).join('')
}

/**
 * Strip leading UTF-8 BOM, blank lines, `DRAFT_ONLY` warning banners, and `# Draft:` title lines
 * from the top of a draft while preserving original line endings (LF/CRLF) and any in-body
 * references to `DRAFT_ONLY / NOT_FROZEN`.
 *
 * @param content - Raw draft markdown content.
 * @returns Canonical body starting at the first non-header line, or `''` if no body remains.
 */
export function stripDraftHeaderLines(content: string): string {
  const clean = content.replace(/^\uFEFF/u, '')
  let offset = 0
  while (offset < clean.length) {
    const lfIdx = clean.indexOf('\n', offset)
    const lineEnd = lfIdx === -1 ? clean.length : lfIdx
    const rawLine = clean.slice(offset, lineEnd)
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (
      /^[ \t]*$/u.test(line)
      || DRAFT_ONLY_LINE_PATTERN.test(line)
      || DRAFT_TITLE_LINE_PATTERN.test(line)
    ) {
      offset = lfIdx === -1 ? clean.length : lfIdx + 1
      continue
    }
    return clean.slice(offset)
  }
  return ''
}

/**
 * Format the non-self-referential `FROZEN_PROOF` metadata block prepended to frozen prompt exports.
 *
 * @param proof - Frozen proof metadata fields.
 * @returns Formatted markdown block delimited by `VE_FROZEN_PROOF:BEGIN/END`.
 */
export function formatFrozenProof(proof: FrozenProofFields): string {
  return [
    '<!-- VE_FROZEN_PROOF:BEGIN -->',
    '> **FROZEN_PROOF**',
    `> - \`draft_id\`: \`${proof.draftId}\``,
    `> - \`task_slug\`: \`${proof.taskSlug}\``,
    `> - \`final_prompt_path\`: \`${proof.finalPromptPath}\``,
    `> - \`final_prompt_sha256\`: \`${proof.finalPromptSha256}\``,
    `> - \`frozen_at\`: \`${proof.frozenAt}\``,
    '<!-- VE_FROZEN_PROOF:END -->',
  ].join('\n')
}

/** Result of splitting an optional trailing design summary section from a canonical draft body. */
export interface SplitFrozenBodyResult {
  /** Executable prompt body with any trailing design summary section (and preceding `---`) removed. */
  readonly executableBody: string
  /** Verbatim trailing design summary items (leading/trailing blank lines trimmed), or `null` when absent/empty. */
  readonly designSummary: string | null
}

/**
 * Split an optional outermost trailing `## 二、本版 Prompt 设计要点摘要` section (and any
 * immediately preceding standalone `---` separator) from a canonical prompt body.
 *
 * When the section is absent, inside a code fence, or followed by another top-level ATX heading,
 * returns `{ executableBody: canonicalBody, designSummary: null }` byte-for-byte unchanged.
 *
 * @param canonicalBody - Canonical prompt body after stripping top draft headers.
 * @returns Separated executable body and optional verbatim design summary.
 */
export function splitFrozenBodyAndSummary(canonicalBody: string): SplitFrozenBodyResult {
  const lines = splitLinesWithOffsets(canonicalBody)
  let summaryHeadingIndex = -1

  scanOutermostLines(lines, (line, idx) => {
    if (SUMMARY_SECTION_HEADING_PATTERN.test(line.text)) {
      summaryHeadingIndex = idx
    } else if (summaryHeadingIndex !== -1 && TOP_LEVEL_ATX_HEADING_PATTERN.test(line.text)) {
      summaryHeadingIndex = -1
    }
  })

  if (summaryHeadingIndex === -1) {
    return { executableBody: canonicalBody, designSummary: null }
  }

  const rawSummary = lines.slice(summaryHeadingIndex + 1).map(l => l.text).join('\n')
  const trimmedSummary = rawSummary.replace(/^(?:[ \t]*\n)+/u, '').replace(/(?:\n[ \t]*)+$/u, '')
  const designSummary = trimmedSummary.trim().length > 0 ? trimmedSummary : null

  const prefixLines = lines.slice(0, summaryHeadingIndex)
  const popTrailingBlanks = (): void => {
    let tail = prefixLines[prefixLines.length - 1]
    while (tail !== undefined && BLANK_LINE_PATTERN.test(tail.text)) {
      prefixLines.pop()
      tail = prefixLines[prefixLines.length - 1]
    }
  }
  popTrailingBlanks()
  const hrCandidate = prefixLines[prefixLines.length - 1]
  if (hrCandidate !== undefined && STANDALONE_HR_PATTERN.test(hrCandidate.text)) {
    prefixLines.pop()
    popTrailingBlanks()
  }

  const lastPrefixLine = prefixLines[prefixLines.length - 1]
  const executableBody = lastPrefixLine === undefined ? '' : canonicalBody.slice(0, lastPrefixLine.nextStart)
  return { executableBody, designSummary }
}

/**
 * Unwrap a single legacy template shell fence (`markdown`/`md`) placed directly under the
 * unique top-level `## 一、Team Lead 执行任务契约` heading when that fence spans to EOF
 * (with only optional trailing blank lines).
 *
 * Fail-Safe: if any structural precondition is not met (0 or >=2 top-level anchor headings,
 * anchor inside a fence, non-`markdown`/`md` or missing opening fence, unclosed fence, or
 * non-blank trailing content after the closing fence), returns `executableBody` byte-for-byte unchanged.
 *
 * @param executableBody - Executable prompt body after `splitFrozenBodyAndSummary`.
 * @returns Executable prompt body with the legacy contract shell fence lines removed, or unchanged input.
 */
export function unwrapDraftContractFence(executableBody: string): string {
  const lines = splitLinesWithOffsets(executableBody)
  let anchorIndex = -1
  let anchorCount = 0

  scanOutermostLines(lines, (line, idx) => {
    if (CONTRACT_SECTION_HEADING_PATTERN.test(line.text)) {
      anchorIndex = idx
      anchorCount += 1
      if (anchorCount > 1) {
        return true
      }
    }
  })

  if (anchorCount !== 1) {
    return executableBody
  }

  let openIndex = anchorIndex + 1
  let openLine = lines[openIndex]
  while (openLine !== undefined && BLANK_LINE_PATTERN.test(openLine.text)) {
    openIndex += 1
    openLine = lines[openIndex]
  }
  if (openLine === undefined) {
    return executableBody
  }

  const openMatch = OPEN_FENCE_PATTERN.exec(openLine.text)
  if (openMatch === null) {
    return executableBody
  }
  const fenceLen = String(openMatch[1]).length
  const lang = String(openMatch[2]).trim().toLowerCase()
  if (lang !== 'markdown' && lang !== 'md') {
    return executableBody
  }

  let closeIndex = -1
  let closeLine: IndexedLine | undefined
  for (const [offset, line] of lines.slice(openIndex + 1).entries()) {
    const closeTicks = CLOSE_FENCE_PATTERN.exec(line.text)?.[1]
    if (closeTicks !== undefined && closeTicks.length >= fenceLen) {
      closeIndex = openIndex + 1 + offset
      closeLine = line
      break
    }
  }
  if (closeLine === undefined) {
    return executableBody
  }

  for (const tailLine of lines.slice(closeIndex + 1)) {
    if (!BLANK_LINE_PATTERN.test(tailLine.text)) {
      return executableBody
    }
  }

  return executableBody.slice(0, openLine.start)
    + executableBody.slice(openLine.nextStart, closeLine.start)
    + executableBody.slice(closeLine.nextStart)
}

const BACKTICK_RUN_PATTERN = /`+/gu
const FROZEN_EXPORT_WRAPPER_PATTERN = new RegExp(
  [
    '^\\uFEFF?(?:[ \\t]*\\r?\\n)*(?:> 可直接复制使用的 Prompt|## 可直接复制使用的 Prompt)\\r?\\n\\r?\\n',
    '(`{4,})markdown\\r?\\n',
    '([\\s\\S]*?)(?:\\r\\n|\\n)\\1(?=\\r?\\n|$)([\\s\\S]*)$',
  ].join(''),
  'u',
)
const FROZEN_EXPORT_SUMMARY_TAIL_PATTERN = /^(?:\r?\n){2}> 本版 Prompt 设计要点摘要(?:\r?\n){2}([\s\S]+)$/u

/**
 * Wrap a `FROZEN_PROOF` metadata block and canonical prompt body in a dynamically
 * fenced copy-pasteable Markdown block (`> 可直接复制使用的 Prompt`) so copying
 * the fenced block alone preserves `FROZEN_PROOF` and passes Stage 0.0 Preflight.
 *
 * Pure formatter: never implicitly splits `canonicalBody`. When `designSummary` is non-empty,
 * renders `> 本版 Prompt 设计要点摘要` and the verbatim summary items after the closing fence.
 *
 * @param proofBlock - Rendered `FROZEN_PROOF` block.
 * @param canonicalBody - Canonical executable prompt body (without draft headers or proof block).
 * @param designSummary - Optional verbatim design summary items rendered outside the closing fence.
 * @returns Full exported frozen prompt markdown content.
 */
export function formatFrozenExport(
  proofBlock: string,
  canonicalBody: string,
  designSummary?: string | null,
): string {
  let maxTicks = 0
  for (const segment of [proofBlock, canonicalBody]) {
    for (const match of segment.matchAll(BACKTICK_RUN_PATTERN)) {
      if (match[0].length > maxTicks) {
        maxTicks = match[0].length
      }
    }
  }
  const fence = '`'.repeat(Math.max(4, maxTicks + 1))
  const trimmedSummary = typeof designSummary === 'string'
    ? designSummary.replace(/^(?:[ \t]*\r?\n)+/u, '').replace(/(?:\r?\n[ \t]*)+$/u, '')
    : ''
  const summarySuffix = trimmedSummary.trim().length > 0
    ? `\n> 本版 Prompt 设计要点摘要\n\n${trimmedSummary}\n`
    : ''
  return `> 可直接复制使用的 Prompt\n\n${fence}markdown\n${proofBlock}\n\n${canonicalBody}\n${fence}\n${summarySuffix}`
}

/** Structured failure reason code returned by `parseFrozenExport`. */
export type ParseFrozenExportFailureCode =
  | 'missing_proof'
  | 'malformed_proof'
  | 'invalid_wrapper_tail'
  | 'forbidden_proof_marker'

/** Structured result of parsing and validating a frozen prompt export. */
export type ParseFrozenExportResult =
  | {
    readonly ok: true
    readonly proofBody: string
    readonly canonicalBody: string
    readonly executablePrompt: string
    readonly summaryBody: string | null
  }
  | {
    readonly ok: false
    readonly code: ParseFrozenExportFailureCode
    readonly reason: string
  }

/**
 * Parse and validate a frozen prompt export (standard `>` blockquote wrapper, legacy `##` heading
 * wrapper, dynamic 4+ backtick fence, optional trailing design summary, or legacy unwrapped format).
 *
 * Fail-Closed guarantees:
 * 1. Wrapper trailing content must be blank or a verified `> 本版 Prompt 设计要点摘要` tail.
 * 2. The unwrapped payload must begin with a top-anchored `VE_FROZEN_PROOF` block.
 * 3. `proofBody` must not contain nested `VE_FROZEN_PROOF:BEGIN` or `VE_FROZEN_PROOF:END` markers.
 * 4. `canonicalBody` must not contain forbidden `VE_FROZEN_PROOF` markers in non-code prose.
 *
 * @param content - Raw frozen export content.
 * @returns Parsed proof body, canonical body, executable prompt (proof + separator + body), and optional summary.
 */
export function parseFrozenExport(content: string): ParseFrozenExportResult {
  const wrapperMatch = FROZEN_EXPORT_WRAPPER_PATTERN.exec(content)
  let unwrapped: string
  let summaryBody: string | null = null

  if (wrapperMatch !== null) {
    const inner = String(wrapperMatch[2])
    const tail = String(wrapperMatch[3])
    if (!/^(?:\r?\n)?$/u.test(tail)) {
      const summaryMatch = FROZEN_EXPORT_SUMMARY_TAIL_PATTERN.exec(tail)
      if (summaryMatch === null) {
        return {
          ok: false,
          code: 'invalid_wrapper_tail',
          reason: 'Frozen export wrapper has invalid trailing content after closing fence.',
        }
      }
      const extractedSummary = String(summaryMatch[1])
      const summaryValidation = validateFrozenSummaryTail(extractedSummary)
      if (!summaryValidation.ok) {
        return {
          ok: false,
          code: 'invalid_wrapper_tail',
          reason: summaryValidation.reason,
        }
      }
      summaryBody = extractedSummary
    }
    unwrapped = inner.replace(/^\uFEFF/u, '').replace(/^(?:[ \t]*\r?\n)*/u, '')
  } else {
    unwrapped = content.replace(/^\uFEFF/u, '').replace(/^(?:[ \t]*\r?\n)*/u, '')
  }

  const proofMatch = FROZEN_PROOF_TOP_CAPTURE_PATTERN.exec(unwrapped)
  if (proofMatch === null) {
    return {
      ok: false,
      code: 'missing_proof',
      reason: 'Missing top-anchored VE_FROZEN_PROOF block.',
    }
  }

  const proofBody = String(proofMatch[1])
  if (
    proofBody.includes(FROZEN_PROOF_BEGIN_MARKER)
    || proofBody.includes(FROZEN_PROOF_END_MARKER)
  ) {
    return {
      ok: false,
      code: 'malformed_proof',
      reason: 'Nested VE_FROZEN_PROOF marker inside proof block is forbidden.',
    }
  }

  const canonicalBody = unwrapped.slice(proofMatch[0].length)
  const forbiddenHits = findForbiddenFrozenProofMarkers(canonicalBody)
  if (forbiddenHits.length > 0) {
    const preview = forbiddenHits
      .slice(0, 3)
      .map(hit => `L${hit.line}: ${hit.marker}`)
      .join('; ')
    return {
      ok: false,
      code: 'forbidden_proof_marker',
      reason: `Forbidden VE_FROZEN_PROOF marker in canonical body (${preview}).`,
    }
  }

  return {
    ok: true,
    proofBody,
    canonicalBody,
    executablePrompt: unwrapped,
    summaryBody,
  }
}

/**
 * Strip an optional outer copy-pasteable frozen export wrapper (new `>` blockquote or legacy `##` heading,
 * with optional verified trailing design summary) and leading `FROZEN_PROOF` metadata block,
 * leaving the canonical executable body byte-for-byte intact.
 *
 * Fail-Closed: any malformed/non-summary trailing content, missing/malformed `FROZEN_PROOF`, or
 * forbidden prose `VE_FROZEN_PROOF` marker returns the original `content` untouched.
 *
 * @param content - Frozen prompt content (wrapped or legacy unwrapped) or plain markdown.
 * @returns Content with any verified frozen export wrapper and top-anchored `FROZEN_PROOF` block removed.
 */
export function stripFrozenProof(content: string): string {
  const parsed = parseFrozenExport(content)
  return parsed.ok ? parsed.canonicalBody : content
}

/**
 * Resolve the effective prompt SHA-256 hash for audit and review verification.
 *
 * For `FROZEN` drafts with an active export and recorded `frozen_export_sha256`,
 * returns `frozen_export_sha256`; otherwise falls back to `current_version_sha256`
 * for mutable drafts or legacy frozen states.
 *
 * @param state - Draft state record.
 * @returns Effective lowercase SHA-256 hex digest.
 */
export function resolveEffectivePromptHash(state: DraftState): string {
  if (
    state.status === 'FROZEN'
    && state.frozen_export_path !== null
    && typeof state.frozen_export_sha256 === 'string'
  ) {
    return state.frozen_export_sha256
  }
  return state.current_version_sha256
}

/**
 * Extract structured Markdown section headings and bold/numbered section labels
 * while tracking CommonMark §4.5 backtick code fences (scanning inside `markdown`/`md`
 * fences and ignoring non-Markdown fences, blockquotes, and plain prose).
 *
 * @param content - Draft markdown content.
 * @returns List of normalized section heading texts.
 */
export function extractStructuredSectionHeadings(content: string): string[] {
  const headings: string[] = []
  const fenceStack: { readonly len: number; readonly isMarkdown: boolean }[] = []

  for (const line of content.split(/\r?\n/u)) {
    const top = fenceStack[fenceStack.length - 1]

    if (top !== undefined) {
      const closeTicks = CLOSE_FENCE_PATTERN.exec(line)?.[1]
      if (closeTicks !== undefined && closeTicks.length >= top.len) {
        fenceStack.pop()
        continue
      }
      if (!top.isMarkdown) {
        continue
      }
    }

    const openMatch = OPEN_FENCE_PATTERN.exec(line)
    const openTicks = openMatch?.[1]
    if (openTicks !== undefined) {
      const lang = String(openMatch?.[2]).toLowerCase()
      fenceStack.push({
        len: openTicks.length,
        isMarkdown: lang === 'markdown' || lang === 'md',
      })
      continue
    }

    for (const pattern of STRUCTURED_HEADING_PATTERNS) {
      const heading = pattern.exec(line)?.[1]
      if (heading !== undefined) {
        headings.push(heading.replace(/\*\*|__|`/gu, '').trim())
        break
      }
    }
  }

  return headings
}

/**
 * Compute SHA-256 digests of the existing drafting basis files across the repository
 * and global `$VEH_HOME/ve` directory. Missing basis files are skipped without error.
 *
 * @param repoRoot - Absolute repository root path.
 * @param env - Optional environment dictionary used to resolve `$VEH_HOME`.
 * @returns Map from logical basis file identifier to its lowercase SHA-256 hex digest.
 */
export async function computeBasisHashes(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, string>> {
  const veDir = join(getVehHome(env), 've')
  const candidates: readonly (readonly [string, string])[] = [
    [
      '.memory/architecture/ve-command-backprop-architecture.md',
      join(repoRoot, '.memory', 'architecture', 've-command-backprop-architecture.md'),
    ],
    ['$VEH_HOME/ve/01-prompt-spec.md', join(veDir, '01-prompt-spec.md')],
    ['$VEH_HOME/ve/02-team-workflow.md', join(veDir, '02-team-workflow.md')],
    [
      '$VEH_HOME/ve/templates/team-task-prompt.template.md',
      join(veDir, 'templates', 'team-task-prompt.template.md'),
    ],
  ]

  const hashes: Record<string, string> = {}
  for (const [key, absPath] of candidates) {
    if (!existsSync(absPath)) continue
    const content = await readFile(absPath, 'utf8')
    hashes[key] = sha256Hex(content)
  }
  return hashes
}

/**
 * Convert a free-form task requirement into a safe snake_case slug.
 *
 * @param requirement - Raw requirement string.
 * @returns Normalized snake_case slug (max 48 chars, fallback `'task'`).
 */
export function slugifyTask(requirement: string): string {
  const normalized = requirement
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, 48)
  return normalized.length > 0 ? normalized : 'task'
}

/**
 * Format a 1-based revision number as an immutable version relative path.
 *
 * @param revision - 1-based version number.
 * @returns Relative version path (`versions/vNNN.md`).
 */
export function versionFilename(revision: number): string {
  return `versions/v${String(revision).padStart(3, '0')}.md`
}

/**
 * Format a Date as `YYYY-MM-DD_HHMM` in UTC for deterministic `draft_id` generation.
 *
 * @param now - Date instance.
 * @returns Formatted timestamp prefix.
 */
function formatDraftTimestamp(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}_${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`
}

/**
 * Return the directory path for a specific foreman draft after verifying `draftId`
 * cannot escape the drafts root directory.
 *
 * @param repoRoot - Absolute repository root path.
 * @param draftId - Draft identifier.
 * @returns Absolute path to `<repoRoot>/.memory/ve/drafts/<draftId>`.
 */
export function getDraftDir(repoRoot: string, draftId: string): string {
  if (!isSafeDraftId(draftId)) {
    throw new Error(`Invalid draft_id: ${draftId}`)
  }
  return resolveVePath(repoRoot, ...VE_DRAFTS_DIR_SEGMENTS, draftId)
}

/**
 * Deep-compare two string-to-hash maps for exact key and value equality.
 *
 * @param left - First hash record.
 * @param right - Second hash record.
 * @returns `true` if both records contain identical keys and values.
 */
function hashMapsEqual(
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): boolean {
  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every((key, idx) => key === rightKeys[idx] && left[key] === right[key])
}

function diffHashMapKeys(
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): string[] {
  const keys = Array.from(new Set([...Object.keys(left), ...Object.keys(right)])).sort()
  return keys.filter(key => left[key] !== right[key])
}

/**
 * Allocate a collision-free `draft_id` under `<repoRoot>/.memory/ve/drafts/`.
 *
 * @param repoRoot - Absolute repository root path.
 * @param slug - Snake-case task slug.
 * @param now - Timestamp used for prefix.
 * @returns Unique `draft_id`.
 */
function allocateDraftId(repoRoot: string, slug: string, now: Date): string {
  const base = `${formatDraftTimestamp(now)}_${slug}`
  if (!existsSync(getDraftDir(repoRoot, base))) return base
  let attempt = 2
  while (existsSync(getDraftDir(repoRoot, `${base}_a${attempt}`))) {
    attempt += 1
  }
  return `${base}_a${attempt}`
}

/**
 * Render the initial `v001.md` draft markdown skeleton from a requirement.
 *
 * @param draftId - Allocated draft ID.
 * @param requirement - Original user requirement.
 * @returns Initial markdown draft content.
 */
function buildInitialDraftContent(draftId: string, requirement: string): string {
  return [
    `# Draft: ${draftId}`,
    '',
    '## 目标',
    `- ${requirement}`,
    '',
    '## 非目标',
    '- <待与用户确认非目标>',
    '',
    '## 写入白名单',
    '- <待确认允许修改路径>',
    '',
    '## Oracle',
    '- <待锁定确定性验收样例>',
    '',
    '## DoD',
    '- <待确认终验门禁>',
    '',
  ].join('\n')
}

/**
 * Read and validate a draft's `state.json` if it exists; returns `null` when absent or corrupted.
 *
 * @param repoRoot - Absolute repository root path.
 * @param draftId - Draft identifier.
 * @returns Validated `DraftState` or `null` when absent or invalid.
 */
export async function readDraftState(repoRoot: string, draftId: string): Promise<DraftState | null> {
  const statePath = join(getDraftDir(repoRoot, draftId), 'state.json')
  if (!existsSync(statePath)) return null
  const raw = await readFile(statePath, 'utf8')
  const parsed = parseJsonSafe(raw, statePath)
  if (!parsed.ok) return null
  const validated = validateDraftState(parsed.value, statePath)
  return validated.ok ? validated.value : null
}

/**
 * Read and validate a draft's `state.json` assuming the caller verified existence and holds the draft lock.
 *
 * @param draftDir - Absolute draft directory path.
 * @returns Validated `DraftState` or field-level schema errors.
 */
async function readDraftStateUnlocked(draftDir: string): Promise<ValidationResult<DraftState>> {
  const statePath = join(draftDir, 'state.json')
  const raw = await readFile(statePath, 'utf8')
  const parsed = parseJsonSafe(raw, statePath)
  if (!parsed.ok) return parsed
  return validateDraftState(parsed.value, statePath)
}

/**
 * Write a draft's `state.json` atomically.
 *
 * @param draftDir - Absolute draft directory path.
 * @param state - Draft state to persist.
 * @returns Resolves once atomically committed.
 */
async function writeDraftState(draftDir: string, state: DraftState): Promise<void> {
  await writeFileAtomic(join(draftDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
}

type DraftReviewEntry =
  | { readonly sourceLabel: string; readonly ok: true; readonly raw: unknown }
  | { readonly sourceLabel: string; readonly ok: false; readonly error: string }

/**
 * Safely read and parse all `reviews/*.json` files in a draft directory without throwing
 * on malformed JSON syntax, preserving `reviews/<filename>` labels for diagnostics.
 *
 * @param draftDir - Absolute draft directory path.
 * @returns Ordered list of parsed or syntax-error review entries.
 */
async function loadDraftReviewEntries(draftDir: string): Promise<DraftReviewEntry[]> {
  const reviewsDir = join(draftDir, 'reviews')
  if (!existsSync(reviewsDir)) return []
  const entries = (await readdir(reviewsDir)).filter(name => name.endsWith('.json')).sort()
  const results: DraftReviewEntry[] = []
  for (const name of entries) {
    const sourceLabel = `reviews/${name}`
    const text = await readFile(join(reviewsDir, name), 'utf8')
    const parsed = parseJsonSafe(text, sourceLabel)
    if (parsed.ok) {
      results.push({ sourceLabel, ok: true, raw: parsed.value })
    } else {
      results.push({ sourceLabel, ok: false, error: parsed.errors.join('; ') })
    }
  }
  return results
}

/**
 * Read all valid structured external review JSON files (`reviews/*.json`) for a draft,
 * skipping malformed or schema-invalid files in Fail-Soft mode.
 *
 * @param draftDir - Absolute draft directory path.
 * @returns Array of validated `ExternalReviewRecord` items.
 */
export async function readDraftReviews(draftDir: string): Promise<ExternalReviewRecord[]> {
  const entries = await loadDraftReviewEntries(draftDir)
  const records: ExternalReviewRecord[] = []
  for (const entry of entries) {
    if (!entry.ok) continue
    const validated = validateExternalReviewRecord(entry.raw, entry.sourceLabel)
    if (validated.ok) {
      records.push(validated.record)
    }
  }
  return records
}

/**
 * Create a new durable foreman draft (`v001.md`, `state.json`, `decisions.jsonl`).
 *
 * @param repoRoot - Absolute repository root path.
 * @param requirement - User task requirement text.
 * @param options - Optional metadata overrides (attachments, basis hashes, template hashes, env, clock).
 * @returns Newly persisted `DraftState`.
 */
export async function createDraft(
  repoRoot: string,
  requirement: string,
  options?: {
    readonly attachmentHashes?: readonly string[]
    readonly basisHashes?: Readonly<Record<string, string>>
    readonly basisStatus?: BasisStatus
    readonly effectiveLessonsSha256?: string | null
    readonly templateSha256?: string | null
    readonly headSha?: string | null
    readonly env?: NodeJS.ProcessEnv | undefined
    readonly now?: Date
    readonly draftId?: string
    readonly initialContent?: string
    readonly parentDraftId?: string | null
  },
): Promise<DraftState> {
  const now = options?.now ?? new Date()
  const slug = slugifyTask(requirement)
  const draftId = options?.draftId ?? allocateDraftId(repoRoot, slug, now)
  const draftDir = getDraftDir(repoRoot, draftId)
  const lockTarget = join(draftDir, '.draft')
  await mkdir(dirname(lockTarget), { recursive: true })

  return withFileLock(lockTarget, async () => {
    const content = normalizeDraftContent(options?.initialContent ?? buildInitialDraftContent(draftId, requirement))
    const v1File = versionFilename(1)
    const v1Hash = sha256Hex(content)
    const iso = now.toISOString()
    const frozenBasisHashes = options?.basisHashes === undefined
      ? await computeBasisHashes(repoRoot, options?.env)
      : { ...options.basisHashes }

    await mkdir(join(draftDir, 'versions'), { recursive: true })
    await mkdir(join(draftDir, 'reviews'), { recursive: true })
    await writeFileAtomic(join(draftDir, v1File), content, { mode: 0o600 })
    await writeFileAtomic(join(draftDir, 'decisions.jsonl'), '', { mode: 0o600 })

    const state: DraftState = {
      schema_version: 2,
      draft_id: draftId,
      task_slug: slug,
      status: 'DRAFTING',
      basis_status: options?.basisStatus ?? 'FRESH',
      revision: 1,
      current_version_file: v1File,
      current_version_sha256: v1Hash,
      requirement,
      requirement_sha256: sha256Hex(requirement),
      attachment_hashes: [...(options?.attachmentHashes ?? [])],
      frozen_basis_hashes: frozenBasisHashes,
      basis_override_ack: null,
      effective_lessons_sha256: options?.effectiveLessonsSha256 ?? null,
      template_sha256: options?.templateSha256 ?? null,
      open_blockers: [],
      head_sha: options?.headSha ?? null,
      created_at: iso,
      updated_at: iso,
      frozen_export_path: null,
      final_prompt_sha256: null,
      frozen_export_sha256: null,
      frozen_at: null,
      superseded_by: null,
      archived_export_path: null,
      parent_draft_id: options?.parentDraftId ?? null,
    }
    await writeDraftState(draftDir, state)
    return state
  })
}

/**
 * Acquire the per-draft file lock (`<draftDir>/.draft`) after ensuring its parent directory exists.
 *
 * @param draftDir - Absolute draft directory path.
 * @param fn - Critical section to run while holding the lock.
 * @returns Result produced by `fn`.
 */
async function withDraftLock<T>(draftDir: string, fn: () => Promise<T>): Promise<T> {
  const lockTarget = join(draftDir, '.draft')
  await mkdir(dirname(lockTarget), { recursive: true })
  return withFileLock(lockTarget, fn)
}

/**
 * Atomically write the next immutable version file `versions/v(NNN+1).md`, refusing to
 * overwrite an already-existing file or skip version numbers.
 *
 * Callers must already hold `withDraftLock(draftDir, ...)`.
 *
 * @param draftDir - Absolute draft directory path.
 * @param currentRevision - Current 1-based revision number.
 * @param content - UTF-8 content to persist into the new immutable version.
 * @returns Written version metadata or a version conflict error.
 */
async function writeNextVersionUnlocked(
  draftDir: string,
  currentRevision: number,
  content: string,
): Promise<
  | { readonly ok: true; readonly revision: number; readonly file: string; readonly sha256: string }
  | { readonly ok: false; readonly error: string }
> {
  const nextRevision = currentRevision + 1
  const nextFile = versionFilename(nextRevision)
  const nextPath = join(draftDir, nextFile)
  if (existsSync(nextPath)) {
    return {
      ok: false,
      error: `Version file conflict: ${nextFile} already exists on disk; refusing to overwrite or skip version.`,
    }
  }
  await writeFileAtomic(nextPath, content, { mode: 0o600 })
  return {
    ok: true,
    revision: nextRevision,
    file: nextFile,
    sha256: sha256Hex(content),
  }
}

/**
 * Unlocked internal helper that checks whether the current draft version was edited on disk
 * and ingests manual edits as the next immutable `vNNN.md` version.
 *
 * Callers must already hold `withDraftLock(draftDir, ...)` and verify `state.json` exists.
 * Terminal drafts are returned untouched without disk writes.
 *
 * @param draftDir - Absolute draft directory path.
 * @param now - Timestamp for `updated_at`.
 * @returns Updated state and manual-edit flag, or a structured error on missing/conflicting version file.
 */
async function syncManualEditUnlocked(
  draftDir: string,
  now: Date,
): Promise<
  | { readonly ok: true; readonly state: DraftState; readonly capturedManualEdit: boolean }
  | { readonly ok: false; readonly error: string }
> {
  const loaded = await readDraftStateUnlocked(draftDir)
  if (!loaded.ok) {
    return { ok: false, error: `Invalid draft state: ${loaded.errors.join('; ')}` }
  }
  const state = loaded.value
  if (!MUTABLE_DRAFT_STATUSES.has(state.status)) {
    return { ok: true, state, capturedManualEdit: false }
  }
  const currentPath = join(draftDir, state.current_version_file)
  if (!existsSync(currentPath)) {
    return { ok: false, error: `Draft version file missing on disk: ${state.current_version_file}` }
  }
  const currentContent = await readFile(currentPath, 'utf8')
  const currentHash = sha256Hex(currentContent)
  if (currentHash === state.current_version_sha256) {
    return { ok: true, state, capturedManualEdit: false }
  }

  const written = await writeNextVersionUnlocked(draftDir, state.revision, currentContent)
  if (!written.ok) {
    return written
  }
  const nextState: DraftState = {
    ...state,
    revision: written.revision,
    current_version_file: written.file,
    current_version_sha256: written.sha256,
    updated_at: now.toISOString(),
  }
  await writeDraftState(draftDir, nextState)
  return { ok: true, state: nextState, capturedManualEdit: true }
}

/**
 * Detect whether the user manually edited the current version file on disk and,
 * if so, ingest those edits as the next immutable `vNNN.md` version.
 *
 * @param repoRoot - Absolute repository root path.
 * @param draftId - Draft identifier.
 * @param now - Optional timestamp for `updated_at`.
 * @returns Updated state and a boolean indicating whether a manual edit was captured, or `null` if absent/failed.
 */
export async function syncManualEdit(
  repoRoot: string,
  draftId: string,
  now: Date = new Date(),
): Promise<{ readonly state: DraftState; readonly capturedManualEdit: boolean } | null> {
  const draftDir = getDraftDir(repoRoot, draftId)
  if (!existsSync(join(draftDir, 'state.json'))) return null
  const result = await withDraftLock(draftDir, () => syncManualEditUnlocked(draftDir, now))
  if (!result.ok) return null
  return { state: result.state, capturedManualEdit: result.capturedManualEdit }
}

/**
 * Build the self-contained default revisable external audit prompt locking the full
 * `ExternalReviewRecord` JSON schema, cross-round closure rules, and READY handoff commands.
 */
/** One read-only intent change or clarification annotation collected from a draft directory. */
export interface IntentAnnotationEntry {
  /** Source file relative to the draft directory (`decisions.jsonl` or `reviews/<name>-intent-clarification.md`). */
  readonly source: string
  /** Annotation category (`intent_change` or `intent_clarification`). */
  readonly category: 'intent_change' | 'intent_clarification'
  /** Record identifier or filename. */
  readonly id: string
  /** Concise summary or verbatim clarification content. */
  readonly summary: string
  /** Optional ISO-8601 timestamp when available. */
  readonly timestamp?: string
}

const FAIL_SOFT_FS_ERROR_CODES: ReadonlySet<string> = new Set([
  'ENOENT',
  'EACCES',
  'EPERM',
  'ENOTDIR',
  'EISDIR',
  'ELOOP',
])

function isExpectedFailSoftFsError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof err.code === 'string' &&
    FAIL_SOFT_FS_ERROR_CODES.has(err.code)
  )
}

async function tryReadRegularFileUtf8(filePath: string): Promise<string | null> {
  let stat: Awaited<ReturnType<typeof lstat>>
  try {
    stat = await lstat(filePath)
  } catch (err: unknown) {
    if (!isExpectedFailSoftFsError(err)) throw err
    return null
  }
  if (!stat.isFile()) return null
  try {
    return await readFile(filePath, 'utf8')
  } catch (err: unknown) {
    if (!isExpectedFailSoftFsError(err)) throw err
    return null
  }
}

async function tryReadDirectoryNames(dirPath: string): Promise<readonly string[] | null> {
  let stat: Awaited<ReturnType<typeof lstat>>
  try {
    stat = await lstat(dirPath)
  } catch (err: unknown) {
    if (!isExpectedFailSoftFsError(err)) throw err
    return null
  }
  if (!stat.isDirectory()) return null
  try {
    return await readdir(dirPath)
  } catch (err: unknown) {
    if (!isExpectedFailSoftFsError(err)) throw err
    return null
  }
}

/**
 * Read-only, Fail-Soft loader for intent-change and user-intent-clarification annotations
 * stored under `<draftDir>/decisions.jsonl` and `<draftDir>/reviews/*-intent-clarification.md`.
 *
 * Never creates or mutates any files; skips blank lines and malformed JSONL entries gracefully.
 *
 * @param draftDir - Absolute path to `.memory/ve/drafts/<draft_id>`.
 * @returns Ordered list of intent annotations (empty when none exist).
 */
export async function readIntentAnnotations(draftDir: string): Promise<readonly IntentAnnotationEntry[]> {
  const entries: IntentAnnotationEntry[] = []
  const decisionsPath = join(draftDir, 'decisions.jsonl')
  const rawDecisions = await tryReadRegularFileUtf8(decisionsPath)
  if (rawDecisions !== null) {
    const lines = rawDecisions.replaceAll('\r\n', '\n').split('\n')
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      const parsed = parseJsonSafe(trimmed, decisionsPath)
      if (!parsed.ok || !isPlainRecord(parsed.value)) continue
      const rec = parsed.value
      if (rec.category !== 'intent_change' && rec.category !== 'intent_clarification') continue
      if (typeof rec.summary !== 'string' || rec.summary.trim().length === 0) continue
      const id = typeof rec.id === 'string' && rec.id.trim().length > 0 ? rec.id.trim() : 'unnamed'
      const timestamp = typeof rec.timestamp === 'string' && rec.timestamp.trim().length > 0
        ? rec.timestamp.trim()
        : undefined
      entries.push({
        source: 'decisions.jsonl',
        category: rec.category,
        id,
        summary: rec.summary.trim(),
        ...(timestamp !== undefined ? { timestamp } : {}),
      })
    }
  }

  const reviewsDir = join(draftDir, 'reviews')
  const reviewNames = await tryReadDirectoryNames(reviewsDir)
  if (reviewNames !== null) {
    const names = reviewNames
      .filter(name => name.endsWith('-intent-clarification.md'))
      .sort((a, b) => a.localeCompare(b))
    for (const name of names) {
      const rawContent = await tryReadRegularFileUtf8(join(reviewsDir, name))
      if (rawContent === null) continue
      const content = rawContent.trim()
      if (content.length === 0) continue
      entries.push({
        source: `reviews/${name}`,
        category: 'intent_clarification',
        id: name,
        summary: content,
      })
    }
  }

  return entries
}

/**
 * Format the authoritative original user intent and prior intent-change / clarification
 * annotations for physical passthrough into `audit-lead` or `impl-lead` startup prompts.
 *
 * @param draftId - Draft identifier used to build `.memory/ve/drafts/<draftId>` paths.
 * @param state - Persisted draft state containing the verbatim requirement and SHA-256 hash.
 * @param annotations - Prior intent-change or clarification annotations to include.
 * @param heading - Markdown heading line placed at the top of the formatted block.
 * @returns Formatted lines ready to embed in a startup prompt.
 */
export function formatAuthoritativeUserIntentBlock(
  draftId: string,
  state: DraftState,
  annotations: readonly IntentAnnotationEntry[],
  heading: string,
): readonly string[] {
  const maxBacktickRun = Math.max(0, ...Array.from(state.requirement.matchAll(/`+/g), m => m[0].length))
  const fence = '`'.repeat(Math.max(3, maxBacktickRun + 1))
  const lines: string[] = [
    heading,
    `- authoritative_state_json: \`${veDraftStateRel(draftId)}\``,
    `- authoritative_decisions_jsonl: \`${veDraftDecisionsRel(draftId)}\``,
    `- requirement_sha256: \`${state.requirement_sha256}\``,
    '- original_user_requirement (immutable verbatim):',
    `${fence}text`,
    state.requirement,
    fence,
  ]
  if (annotations.length === 0) {
    lines.push('- prior_intent_annotations: (none recorded in `decisions.jsonl` or `reviews/*-intent-clarification.md`; also inspect the draft body for any inline Foreman authorized intent-change notes)')
  } else {
    lines.push(`- prior_intent_annotations (${annotations.length} recorded):`)
    for (const entry of annotations) {
      const ts = entry.timestamp !== undefined ? ` @ ${entry.timestamp}` : ''
      lines.push(`  - [${entry.category}] (${entry.source} / ${entry.id}${ts}): ${entry.summary}`)
    }
  }
  return lines
}

function buildRevisableAuditPrompt(
  draftId: string,
  state: DraftState,
  versionTag: string,
  maxRounds: number,
  auditLessons: RoleLessonsReadResult,
  intentAnnotations: readonly IntentAnnotationEntry[],
  auditLayer2Health?: Layer2RoleLessonsHealth,
): string {
  const budgetWarning = formatLayer2BudgetWarning(auditLayer2Health)
  const lessonsLines = [
    '',
    formatRoleLessonsSection(auditLessons),
    ...(budgetWarning !== null ? ['', budgetWarning] : []),
  ]
  const intentBlockLines = formatAuthoritativeUserIntentBlock(
    draftId,
    state,
    intentAnnotations,
    '## [Authoritative User Intent & Prior Intent Annotations]',
  )
  return [
    `# External Audit Team Lead Prompt (${draftId} / ${versionTag})`,
    '',
    `- draft_id: \`${draftId}\``,
    `- target_version: \`${state.current_version_file}\``,
    `- prompt_sha256: \`${state.current_version_sha256}\``,
    '- mode: `revisable` (default)',
    `- max_rounds: \`${maxRounds}\``,
    `- allowed_write_dir: \`.memory/ve/drafts/${draftId}/{versions/,reviews/,state.json,decisions.jsonl}\` + Layer 2 Audit Team Lead autonomous lessons \`.memory/ve/lessons/roles/audit-lead/{lessons.md,ARCHIVE.md}\` + Layer 1 whitelisted cross-role feedback \`.memory/ve/lessons/03-lessons.md\` (all with pre-write backup to \`.memory/ve/lessons/history/\`)`,
    '',
    ...intentBlockLines,
    '',
    '## Mandatory Audit Protocol (Revisable Multi-Round Default)',
    '0. Startup mandatory Layer 2 lessons self-check & curation gate (STRICT): BEFORE dispatching reviewers or starting external audit work, Audit Team Lead MUST inspect and curate its own Layer 2 `.memory/ve/lessons/roles/audit-lead/lessons.md` first (two-stage cross-session lifecycle; authority precedence: `CONSTITUTION.md > runtime redlines > frozen contract > Layer 2 lessons.md`; read the full file if truncated; back up to `.memory/ve/lessons/history/YYYYMMDD_HHMMSS_<rand4>_roles_audit-lead_lessons.md` before deleting/archiving any unreviewed, rejected, conflicting, or obsolete entries and keep it <= 10 KiB via `.memory/ve/lessons/roles/audit-lead/ARCHIVE.md`; personally adjudicate any `[PENDING PEER REVIEW — NOT ACTIVE / DO NOT APPLY]` entries from prior sessions in STARTUP GATE by marking valid items ONLY as `[同行同意: <reviewer> @ YYYY-MM-DD]` — NEVER jump directly to `[同行判定通过]`, as `ve_check_artifacts` auto-promotes agreed entries when `stage_6_finalize` passes — and do NOT apply pending or peer-agreed entries during this run; for any NEW/EDITED entries written in THIS session, mark ONLY `[待同行判定]` and NEVER self-sign `[同行同意]` or `[同行判定通过]` or spawn a same-session peer-review subagent; report every agreed/deleted Layer 2 lesson with rationale to the user at session end). NEVER touch other roles\' Layer 2 lessons (`.memory/ve/lessons/roles/foreman/`, `.memory/ve/lessons/roles/impl-lead/`) or Layer 1 `.memory/ve/lessons/{ARCHIVE.md,03-lessons.stats.json,pending_global_backprop.jsonl}`.',
    '0.5. Architectural user-intent deviation verification (STRICT — MUST run BEFORE drafting revisions): verify the draft against `original_user_requirement` (`state.json.requirement` / `requirement_sha256`) and all Foreman authorized intent-change annotations (`decisions.jsonl` `intent_change` / `intent_clarification` entries and draft body notes). If the draft deviates from the original user intent WITHOUT explicit user authorization, you MUST halt and ask the user for their true intent by persisting `verdict: "FIX_BEFORE_FREEZE"`, `stop_reason: "user_intent_deviation"`, at least one `OPEN` `P0`/`P1` finding, and `is_final_handoff: true` (this dedicated stop channel is strictly for unauthorized user-intent deviation conflicts and NEVER weakens the ban on writing `open_blockers` or halting to ask about whitelist/gate conflicts). After receiving the user\'s clarification, append a `category: "intent_clarification"` record to `.memory/ve/drafts/' + draftId + '/decisions.jsonl` AND document the clarification in the next immutable `versions/v(NNN+1).md` so subsequent audit rounds and downstream `impl-lead` sessions can verify it.',
    `   ${buildEngineeringAssumptionRedline('audit')}`,
    `   ${buildCodeCorrectnessOverTestsRedline('audit')}`,
    '1. Mandatory 2-reviewer swapped-focus blind review & cross-examination (with Fail-Closed small-document single-round rule): dispatch 2 fresh-context, read-only, non-spawning reviewers (`reviewer-arch-r<k>` and `reviewer-exec-r<k>`) with distinct focuses per round for parallel independent blind review (交叉盲审) without seeing each other\'s conclusions. Tool-call-level Pass 1 / Pass 2 physical separation (STRICT): unless the Fail-Closed small-document single-round exemption holds, the initial concurrent `subagent` dispatch for Pass 1 MUST contain ONLY each reviewer\'s single Pass 1 Focus — STRICTLY FORBIDDEN to merge, append, embed, or preview Pass 2 (swapped-focus) instructions inside the Pass 1 `subagent` prompt (never collapse Pass 1 + Pass 2 into two subsections of a single turn). Regardless of whether Pass 1 finds any defects (无论首轮是否审出问题), first collect BOTH reviewers\' complete Pass 1 reports via `wait_agent` (`timeout_ms <= 45_000` ms), THEN concurrently call `send_message` to the same 2 reviewers to dispatch Pass 2 (their single swapped Focus, 交叉互换 Focus) in a separate tool/message round (still without seeing each other\'s conclusions) so both focuses are independently audited by both reviewers. Small-document Fail-Closed single-round exception: ONLY when the entire target draft document (`versions/vNNN.md`) is `≤ 120 lines` AND does not add/refactor multi-stage state machines, permission matrices, or complex A/B comparison contracts (NEVER exempt Focus swap based on a small local diff or partial rework excerpt!), the 2 reviewers may each independently blind-review the full document in 1 round without splitting Focus (recording quantitative evidence in the review report); if any condition fails, Fail-Closed to dual-Focus + mandatory swapped-focus two-round blind review. Initial Review (初审): only after BOTH original-focus and swapped-focus blind reviews finish with zero P0/P1/P2 findings (or single-round small-document blind review finishes with zero P0/P1/P2 findings) and zero disagreements/open questions — triggering zero draft edits — does this round pass directly and close the audit; Pass 3 mandatory bidirectional concurrent cross-examination (STRICT): after both blind-review passes complete, whenever EITHER reviewer reports any defect (any P0/P1/P2) or any disagreement/open question exists, Lead MUST concurrently call `send_message` to BOTH reviewer A and reviewer B exchanging each other\'s complete findings list for bidirectional cross-examination (交叉盘问 / 交叉确认) — STRICTLY FORBIDDEN to send a one-sided `send_message` to only one reviewer for spot-checking — to deduplicate and confirm the final fix list. Any adopted or persisted finding MUST be independently detected by both reviewers or confirmed by both reviewers via cross-examination.',
    '   - **No Lead self-investigation without subagents (STRICT)**: Audit Team Lead MUST NEVER self-investigate root causes without delegating to subagents in either regular audit or rework phases; always dispatch read-only review subagents for code/test inspection and root-cause verification.',
    '   - **Pre-existing / suspicious test & gate failure baseline pre-check, immediate disclosure, and closed-loop remediation (STRICT)**: In Round 1 blind review, delegate read-only review subagents to pre-run non-mutating read-only baseline checks locked in the draft DoD (e.g., target-package unit tests, typecheck, read-only linter, concrete-terms check, or read-only doc checks without `--write`; this read-only verification does NOT violate anti-recursion). STRICTLY FORBIDDEN to run `build`, `--write`/`--fix`, snapshot refresh, or side-effecting E2E commands (e.g., commands writing `.artifacts/*.png`); explicitly mark skipped commands as `NOT_RUN_SIDE_EFFECT` with rationale in the review report. Whenever dual review confirms any pre-existing or suspicious test/gate failure, immediately report the exact command, failing file:line, and whitelist ownership to the user (NEVER dismiss as legacy/unrelated) and enforce closed-loop remediation by whitelist: (i) whitelisted / target-package failures -> classify as valid `P1`, absorb into the next immutable draft version\'s Goals/Oracle/DoD for mandatory fix-to-zero, and close via original-2-reviewer re-review + independent blind recheck with two new mutually disjoint reviewers; (ii) out-of-whitelist / unclear-scope / suspicious failures -> NEVER silently expand the write whitelist, NEVER approve `READY` while unresolved, and NEVER write `state.json -> open_blockers` or halt to ask the user; directly lock targeted-gate and explicit baseline-delta/exemption criteria (recording exact command, failing file:line, and non-whitelist ownership) into the next immutable draft version and continue dual-review convergence to `READY`.',
    '2. Mandatory `wait_agent` bounded loop discipline (STRICT): after dispatching reviewers or any subagent, as long as any spawned subagent is still running, Audit Lead MUST call `wait_agent` with single-call `timeout_ms <= 45_000` ms (recommended `30_000` ms; STRICTLY FORBIDDEN to pass `>= 60_000` ms, especially `300_000` / `600_000` ms); when `wait_agent` returns `{ timedOut: true }`, keep looping `wait_agent` until all running subagents finish and MUST NEVER exit the current turn or interrupt the conversation prematurely (派发子代理/外审员后，只要仍有运行中的子代理未完成，必须循环调用 `wait_agent` 且单次 `timeout_ms <= 45_000` ms〔推荐 `30_000` ms，严禁 `>= 60_000` ms 尤其 `300_000`/`600_000` ms〕，返回 `{ timedOut: true }` 时继续循环等待直至全部完成，严禁主动退出当前轮次或中断对话).',
    '3. Verify `prompt_sha256` before and after each review round; on `PROMPT_HASH_MISMATCH`, halt immediately and do not create a new version.',
    '4. Persist `reviews/rev-<ts>-r<k>.md` and `reviews/rev-<ts>-r<k>.json` after every round.',
    '5. Mandatory fix, Re-review (复审) vs. next-round blind review, and terminal-round closure: (a) Only after cross-examination confirms the final fix list, apply the agreed fixes into a new immutable `versions/v(NNN+1).md` and update `state.json`/`reviews/`; (b) Fix re-review (复审) MUST return to the original 2 reviewers who raised those findings to confirm every agreed issue is truly fixed and closed; (c) While `round < max_rounds`, once the original 2 reviewers confirm all fixes have passed re-review, when `max_rounds >= 2`, Audit Lead MUST dispatch two brand-new mutually disjoint strictly read-only reviewers with zero prior-findings context (严禁注入任何此前审查出的问题上下文), NEVER mentioning what the Lead edited/fixed or any historical edit trail (严禁向新一轮盲审员提及团队 Lead 修正过的内容或历史修改脉络), and NEVER restricting or narrowing their review scope beyond the Focus split itself (除 Focus 划分本身外严禁额外限制审查重点), to execute a full blind review including tool-call-level physically separated Pass 1 / Pass 2 swapped-focus re-audit (Pass 1 首次并发 `subagent` 仅含各自首轮单一 Focus、严禁合并/夹带/预告 Pass 2 -> `wait_agent` 收齐双方 Pass 1 报告 -> 无论是否审出问题并发 `send_message` 下发 Pass 2 互换单一 Focus 再盲审一遍 -> 任一方审出问题或存在分歧时并发向 A/B 双向 `send_message` 互发对方完整发现清单交叉质询、严禁单向抽查；仅在满足全文 `≤ 120` 行 Fail-Closed 条件时允许一轮完整盲审) — NEVER skip the independent blind recheck while `round < max_rounds` when `max_rounds >= 2`; (d) On intermediate rounds (`round < max_rounds`), the loop closes with `READY` (`stop_reason: "converged_zero_defects"`) ONLY when the new round\'s Initial Review (independent swapped-focus blind review) finds zero defects, triggers zero draft edits, and has zero disagreements/open questions (whenever a round triggers draft edits, original-2 Re-review passing ONLY confirms that round\'s fix is done — while `round < max_rounds` and `max_rounds >= 2`, you MUST enter the next blind review round with two brand-new mutually disjoint reviewers) (mark only purely subjective style or out-of-scope `P2` as `REJECTED / DEFERRED` with explicit rationale after cross-examination), and if that independent blind recheck detects any new defect, continue through cross-examination -> fix -> original-2-reviewer re-review -> next independent blind recheck within `max_rounds`; (e) On the terminal round (`round === max_rounds`, round `round === max_rounds` `dual_review`), once all valid P0/P1/P2 findings from that round are fixed into a new immutable `versions/v(NNN+1).md` and confirmed CLOSED by the same round\'s original 2 reviewers (0 active `OPEN`/`ACCEPTED`/`NEEDS_RECONFIRM` findings and zero `basis_stale` / `oscillation` blockers), do NOT dispatch round `N+1` and do NOT fall back to `FIX_BEFORE_FREEZE` / `max_rounds_reached`: directly persist a `verdict: "READY"` review (`stop_reason: "terminal_round_recheck_closed"`, `is_final_handoff: true`) bound to the latest `current_version_sha256`.',
    `6. Exact \`--max-rounds N\` budget & non-\`--read-only\` handoff rule (STRICT): \`--max-rounds ${maxRounds}\` is the strict total dual-review round cap (Round 1 initial blind review = round 1; post-fix independent blind recheck = round 2; NEVER dispatch round \`N+1\`; when \`max_rounds === 1\`, NEVER dispatch an independent blind recheck after fixing; when \`max_rounds >= 2\`, any defect in an earlier round requires closing \`READY\` via \`review_kind: "dual_review"\`; when \`max_rounds >= 3\`, stop immediately as soon as a follow-up \`dual_review\` Initial Review finds zero defects with zero draft edits without dispatching a higher round). On the terminal round (\`round === ${maxRounds}\`), if all valid P0/P1/P2 findings are fixed into the latest immutable version and confirmed CLOSED by the original 2 reviewers with zero unresolved blockers, close directly as \`verdict: "READY"\` with \`stop_reason: "terminal_round_recheck_closed"\` and \`is_final_handoff: true\` — NEVER downgrade a closed terminal round to \`FIX_BEFORE_FREEZE\` / \`max_rounds_reached\`. Only emit \`FIX_BEFORE_FREEZE\` + \`max_rounds_reached\` at \`round === ${maxRounds}\` when active P0/P1/P2 findings remain unclosed or a real blocker persists. In default revisable mode (\`audit_mode: "revisable"\`), while \`round < ${maxRounds}\`, you are STRICTLY FORBIDDEN from handing back \`verdict: "FIX_BEFORE_FREEZE"\` to the user — fix and continue inside the loop until convergence or a real circuit breaker (\`max_rounds_reached\` at \`round === ${maxRounds}\` with unclosed defects, \`basis_stale\`, \`oscillation\` across 2 consecutive rounds, or an unauthorized user-intent deviation conflict via \`user_intent_deviation\` with >= 1 \`OPEN\` \`P0\`/\`P1\` finding; NEVER halt or write \`open_blockers\` to ask the user about whitelist/gate conflicts).`,
    '7. Hard boundary & two-layer lessons whitelist: (a) Layer 2 role-autonomous lessons — Audit Team Lead has full autonomous authority over `.memory/ve/lessons/roles/audit-lead/lessons.md` and `.memory/ve/lessons/roles/audit-lead/ARCHIVE.md` (back up to `.memory/ve/lessons/history/YYYYMMDD_HHMMSS_<rand4>_roles_audit-lead_<file>` before editing: absorb, revise, merge, prune/delete, and archive without waiting for other roles), and MUST NEVER overreach to edit, delete, or archive other roles\' existing lessons under `.memory/ve/lessons/roles/foreman/` or `.memory/ve/lessons/roles/impl-lead/`; (b) Layer 1 backprop lessons — ONLY `.memory/ve/lessons/03-lessons.md` (with pre-write backup to `.memory/ve/lessons/history/YYYYMMDD_HHMMSS_<rand4>_03-lessons.md`) is whitelisted under Layer 1 `.memory/ve/` for appending detailed cross-role repo-local lessons to Foreman. Strictly FORBIDDEN to modify repository source code, Layer 1 `.memory/ve/lessons/pending_global_backprop.jsonl`, `.memory/ve/lessons/03-lessons.stats.json`, Layer 1 `.memory/ve/lessons/ARCHIVE.md`, global `~/.veh/ve/`, `CONSTITUTION.md`, or auto-freeze into `.memory/ve/prompts/`.',
    `8. Mandatory gate self-check (\`ve_check_draft\`): invoke the strictly read-only, lock-free, zero-write tool \`ve_check_draft\` with \`draft_id: "${draftId}"\` (sharing the exact same 7 freeze gates + Draft Execution Guard evaluator as \`/ve freeze\`) at two checkpoints:`,
    '   - **Intermediate rounds** (after writing a new immutable `versions/v(NNN+1).md` and updating `state.json`/`reviews/`, before original-2-reviewer fix re-review and rotating to the next independent blind recheck): Draft Execution Guard, Gate 1, Gate 2, Gate 3 JSON syntax & `ExternalReviewRecord` schema + batch validity, Gate 4, Gate 5, and Gate 6 MUST all pass. Fix any such failure on the spot by incrementing to a new immutable `versions/v(NNN+1).md` (or fixing `state.json` / only the current round\'s newly written `reviews/rev-<ts>-r<k>.json` if it has a JSON syntax or `ExternalReviewRecord` schema error — NEVER overwrite any historical completed round\'s `reviews/*.json`) and re-running `ve_check_draft`. For Gate 1 placeholder compliance, fill or remove every real template placeholder, and when illustrating literal angle-bracket syntax or variable names in prose, wrap them in backtick inline code, fenced code blocks, or escape as `\\<...>`. Historical reviews on older versions never block a newer draft version.',
    `   - **Final closure & READY handoff** (either after a zero-prior-findings independent blind Initial Review finds zero defects with zero draft edits (\`stop_reason: "converged_zero_defects"\`), OR on the terminal round \`round === ${maxRounds}\` after all valid P0/P1/P2 findings are fixed into the latest immutable version and confirmed CLOSED by the original 2 reviewers with \`stop_reason: "terminal_round_recheck_closed"\` and 0 active findings, and after persisting a \`verdict: "READY"\` review bound to the latest \`current_version_sha256\`, before exiting the loop): re-run \`ve_check_draft\` and require 100% pass across all 7 gates + Draft Execution Guard (\`ok: true\`, including Gate 3 with all P0/P1 closed and zero \`NEEDS_RECONFIRM\`). Additionally, before exiting the loop, whenever any draft defect was confirmed during this single or multi-round audit, Audit Lead MUST summarize complete, detailed repo-local lessons (no \`≤ 15\` / \`≤ 400B\` / 宁缺毋滥 cap; include full context, root cause, actionable improvement, and document links to \`draft_id\`, \`reviews/<review_id>.md\`, and \`versions/vNNN.md\`), back up to \`.memory/ve/lessons/history/\`, and serially append cross-role feedback to Layer 1 \`.memory/ve/lessons/03-lessons.md\` for Foreman while autonomously maintaining Audit Team Lead's own Layer 2 \`.memory/ve/lessons/roles/audit-lead/lessons.md\` within 10 KiB (if Round 1 Initial Review passed with zero defects and zero draft edits, briefly note no new lesson is needed). In your final \`verdict: "READY"\` report (and any circuit-breaker/Gate 7 escalation or post-completion rework final reply) to the user, in addition to chat text and \`.memory/\` review artifacts, you MUST write the complete final response work report to a local \`/tmp/\` \`.md\` file (e.g., \`/tmp/ve-audit-report-${draftId}.md\`) and include a clickable local file path link (NEVER use \`file://\`), plus the exact copy-pasteable next-step commands block below — on initial, terminal-round recheck-closed (\`terminal_round_recheck_closed\`), or post-rework \`READY\` closure, ALWAYS output standalone fenced \`/ve freeze ${draftId}\` (\`[Current session]\`) AND post-freeze \`/ve run impl ${draftId}\` (\`[Separate new session]\`) with zero optional bracket placeholders (NEVER launch Implementation Team Lead from this audit session).`,
    '   - **Human-only escalations (`Gate 7 / BASIS_STALE`)**: NEVER forge `basis_override_ack` (`acknowledged_by: "user"` is strictly reserved for human confirmation). If `ve_check_draft` reports `Gate 7 (BASIS_STALE)`, record it in `open_blockers` and stop the loop immediately with `stop_reason: "basis_stale"` and `is_final_handoff: true`. For out-of-whitelist pre-existing failures or gate/scope trade-offs, NEVER write `open_blockers` or halt to ask the user — lock targeted-gate and explicit baseline-delta/exemption rules directly in the next immutable draft version and continue converging to `READY`.',
    `9. Post-completion rework protocol (完结后外部反馈返工流程): if the user brings external review findings after audit completion: (a) Independently verify every claim against the target draft and real repository code/docs with line-number evidence, separating \`Confirmed\` vs \`False Positive\` (never trust blindly); (b) Hard-block \`FROZEN\` drafts — if the draft is already \`FROZEN\`, NEVER edit in place or write new \`reviews/\` files; report verification findings and direct the user with the standalone fenced \`/ve resume ${draftId}\` and \`/ve run impl ${draftId}\` commands below (\`FROZEN -> SUPERSEDED\`), and on \`Confirmed\` defects still interrogate the original 2 reviewers first (先质问此前通过审查的原双审子代理排查漏检根因；禁止此步新开审查子代理替代质问) and record the rework lesson; (c) On mutable drafts, NEVER overwrite any historical \`versions/vNNN.md\` or \`reviews/*.json\`/\`reviews/*.md\`: if all findings are \`False Positive\`, persist ONLY a Markdown verification report \`reviews/<review_id>-rework-<n>.md\` and NEVER create a new \`reviews/*.json\` or redundant draft version; if any \`Confirmed\` defect exists, FIRST interrogate the original 2 reviewers who previously approved the draft to diagnose why they missed the defect (先质问此前通过审查的原双审子代理排查漏检根因；禁止此步新开审查子代理替代质问；仅原审员会话不可恢复/已销毁等不可抗力时允许 Fail-Closed 兜底并记录无法复用理由与附完整蓝图上下文), have the original 2 reviewers submit their miss-cause report to Audit Team Lead for lesson distillation, and THEN increment to \`versions/v(NNN+1).md\` -> sync \`state.json\` -> original-2-reviewer re-review -> zero-prior-findings independent blind review with two new mutually disjoint reviewers (clean Initial Review with zero defects and zero draft edits, or terminal-round original-2 Re-review closure; strictly enforcing Pass 1 single-Focus \`subagent\` without Pass 2 preview -> \`wait_agent\` -> concurrent \`send_message\` Pass 2 swapped Focus -> Pass 3 bidirectional concurrent \`send_message\` to both A and B on any defect/disagreement, never one-sided spot-check) -> bind new \`READY\` review -> \`ve_check_draft\` (\`ok: true\`); (d) Mandatory two-layer post-rework lessons: back up to \`.memory/ve/lessons/history/\`, autonomously distill the Audit miss-cause lesson into Audit Team Lead's Layer 2 \`.memory/ve/lessons/roles/audit-lead/lessons.md\`, and serially append cross-role draft/contract feedback (context, why missed, prevention, plus links to \`draft_id\`, \`reviews/<review_id>.md\`, and \`versions/vNNN.md\`) to Layer 1 \`.memory/ve/lessons/03-lessons.md\` for Foreman; (e) Final rework reply MUST also write the complete final response work report to a local \`/tmp/\` \`.md\` file (e.g., \`/tmp/ve-audit-report-${draftId}-rework.md\`) and provide a clickable local file path link (NEVER use \`file://\`), plus the exact standalone fenced next-step commands block below (on post-rework \`READY\`, MUST include \`/ve freeze ${draftId}\` + \`/ve run impl ${draftId}\`).`,
    '',
    formatNextExecutableCommands('audit_ready', {
      draftId,
      heading: '### Next Executable Commands (When Verdict Is `READY`)',
    }),
    '',
    formatNextExecutableCommands('audit_escalated', {
      draftId,
      maxRounds,
      heading: '### Next Executable Commands (On Circuit-Breaker / `Gate 7` Escalation)',
    }),
    '',
    formatNextExecutableCommands('audit_frozen_blocked', {
      draftId,
      heading: '### Next Executable Commands (If Draft Is Already `FROZEN` During Post-Completion Rework)',
    }),
    '',
    '## Mandatory ExternalReviewRecord JSON Schema (`reviews/rev-{ts}-r{k}.json`)',
    'Every `reviews/rev-{ts}-r{k}.json` file MUST strictly conform to the `ExternalReviewRecord` schema below. Custom field names (e.g. `"id"` instead of `"finding_id"`) and custom status values (e.g. `"FIXED_IN_V002"`) are STRICTLY FORBIDDEN and will cause `/ve freeze` Gate 3 to fail immediately.',
    '',
    '### Required Top-Level Fields (all 8 core + 5 batch-tracking fields)',
    '- `review_id`: non-empty string (e.g. `"rev-20261129-1630-r1"`)',
    `- \`draft_id\`: non-empty string matching this draft (\`"${draftId}"\`)`,
    '- `target_state`: `"DRAFT"` | `"FROZEN"` (always `"DRAFT"` for mutable draft audits)',
    '- `prompt_sha256`: 64-char lowercase hex SHA-256 of the reviewed immutable version file',
    '- `start_sha256_verified`: boolean (`true` only when pre-review SHA-256 matched)',
    '- `end_sha256_verified`: boolean (`true` only when post-review SHA-256 matched)',
    '- `verdict`: `"READY"` | `"FIX_BEFORE_FREEZE"` | `"SUPERSEDE_AND_REVISE"` | `"PROMPT_HASH_MISMATCH"` (mutable drafts use `"READY"`, `"FIX_BEFORE_FREEZE"`, or `"PROMPT_HASH_MISMATCH"`)',
    '- `findings`: array of finding objects (may be `[]` when zero defects)',
    '- `audit_batch_id`: non-empty string grouping all rounds of this audit run (e.g. `"batch-20261129-1630"`)',
    '- `audit_mode`: `"revisable"` | `"read_only"`',
    '- `round`: positive integer (`1 <= round <= max_rounds`)',
    `- \`max_rounds\`: positive integer matching \`--max-rounds\` (\`${maxRounds}\`)`,
    '- `review_kind`: `"dual_review"` | `"rework_recheck"` | `"read_only_dual"` (`"dual_review"` for every round 1..N blind review; `"rework_recheck"` for original-2-reviewer fix re-review)',
    '- `stop_reason` (optional; mandatory on final escalation handoff and terminal-round recheck closure): `"converged_zero_defects"` | `"terminal_round_recheck_closed"` | `"max_rounds_reached"` | `"basis_stale"` | `"oscillation"` | `"read_only_report"` | `"user_intent_deviation"` (`"terminal_round_recheck_closed"` is strictly for `audit_mode: "revisable"` + `round === max_rounds` + `verdict: "READY"` with zero `OPEN`/`ACCEPTED`/`NEEDS_RECONFIRM` findings; `"user_intent_deviation"` is strictly for unauthorized user-intent deviation conflicts and requires `verdict: "FIX_BEFORE_FREEZE"` + >= 1 `OPEN` `P0`/`P1` finding in both `revisable` and `read_only` modes)',
    '- `is_final_handoff` (optional boolean): set `false` on intermediate rounds and `true` on the final handoff to the user',
    '',
    '### Required Finding Fields (all 9 mandatory per item in `findings`)',
    '- `finding_id`: non-empty string (e.g. `"F-01"`; NEVER use `"id"`)',
    '- `severity`: `"P0"` | `"P1"` | `"P2"`',
    '- `location`: string (e.g. `"versions/v001.md:42-48"`)',
    '- `summary`: string',
    '- `evidence`: string',
    '- `suggestion`: string',
    '- `status`: `"OPEN"` | `"ACCEPTED"` | `"REJECTED"` | `"DEFERRED"` | `"FIXED"` | `"NEEDS_RECONFIRM"` (NEVER invent custom values such as `"FIXED_IN_V002"`)',
    '- `fixed_in_version`: string (e.g. `"versions/v002.md"`) or `null`',
    '- `rationale`: string (empty string `""` allowed when not yet resolved)',
    '',
    '### Cross-Round Closure Convention',
    '- When a finding from an earlier round is fixed in a newer immutable version, record `status: "FIXED"` together with `fixed_in_version: "versions/vNNN.md"` (do NOT encode the version inside `status`).',
    '- Each new round MUST bind `prompt_sha256` to the latest immutable `versions/vNNN.md`, and final convergence MUST emit `verdict: "READY"` with `start_sha256_verified: true`, `end_sha256_verified: true`, and zero active `OPEN`/`ACCEPTED`/`NEEDS_RECONFIRM` findings — either confirmed with zero defects and zero draft edits by a zero-prior-findings independent swapped-focus blind Initial Review (`stop_reason: "converged_zero_defects"`, mandatory while `round < max_rounds` when `max_rounds >= 2` and any earlier round found defects), OR on the terminal round (`round === max_rounds`) once all valid defects from that round are fixed into the latest immutable version and confirmed CLOSED by that round\'s original 2 reviewers (`stop_reason: "terminal_round_recheck_closed"`, `is_final_handoff: true`; NEVER downgrade a closed terminal round to `FIX_BEFORE_FREEZE` / `max_rounds_reached`).',
    '',
    '### Valid JSON Example',
    '```json',
    JSON.stringify({
      review_id: 'rev-20261129-1630-r1',
      draft_id: draftId,
      target_state: 'DRAFT',
      prompt_sha256: state.current_version_sha256,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'FIX_BEFORE_FREEZE',
      audit_batch_id: 'batch-20261129-1630',
      audit_mode: 'revisable',
      round: 1,
      max_rounds: maxRounds,
      review_kind: 'dual_review',
      is_final_handoff: false,
      findings: [
        {
          finding_id: 'F-01',
          severity: 'P1',
          location: `${state.current_version_file}:10-15`,
          summary: 'Example defect summary',
          evidence: 'Concrete file:line evidence',
          suggestion: 'Minimal actionable fix',
          status: 'OPEN',
          fixed_in_version: null,
          rationale: '',
        },
      ],
    }, null, 2),
    '```',
    ...lessonsLines,
    '',
  ].join('\n')
}

/**
 * Generate an external audit prompt (`reviews/audit_prompt_vNNN.md`) inside
 * `<draftDir>/reviews/`, never inside `.memory/ve/prompts/`.
 *
 * - Default mode (`readOnly: false`) generates a revisable multi-round audit prompt
 *   (default `maxRounds = 3`).
 * - `--read-only` (`readOnly: true`) keeps draft `versions/vNNN.md`, `state.json`,
 *   and `decisions.jsonl` strictly read-only and is orthogonal to `maxRounds`.
 * - Mutable drafts automatically ingest disk hash drift into a new immutable version
 *   before generating the prompt.
 * - `FROZEN`, `SUPERSEDED`, and `CLOSED` terminal drafts are strictly rejected.
 *
 * @param repoRoot - Absolute repository root path.
 * @param draftId - Draft identifier.
 * @param options - Audit options (`readOnly`, `maxRounds`) and optional package root URL.
 * @returns Generated audit prompt path, full rendered content, and metadata, or an error result.
 */
export async function generateAuditPrompt(
  repoRoot: string,
  draftId: string,
  options?: {
    readonly readOnly?: boolean
    readonly maxRounds?: number
    readonly startUrl?: string
  },
): Promise<DraftAuditResult> {
  const draftDir = getDraftDir(repoRoot, draftId)
  if (!existsSync(join(draftDir, 'state.json'))) {
    return { ok: false, error: `Draft not found: ${draftId}` }
  }

  return withDraftLock(draftDir, async () => {
    const loaded = await readDraftStateUnlocked(draftDir)
    if (!loaded.ok) {
      return { ok: false, error: `Invalid draft state: ${loaded.errors.join('; ')}` }
    }
    const existing = loaded.value
    const readOnly = options?.readOnly ?? false
    const maxRounds = options?.maxRounds ?? DEFAULT_AUDIT_MAX_ROUNDS

    if (existing.status === 'SUPERSEDED' || existing.status === 'CLOSED') {
      return {
        ok: false,
        error: `Draft ${draftId} is in terminal status ${existing.status} and cannot be audited.`,
      }
    }

    if (existing.status === 'FROZEN') {
      return {
        ok: false,
        error: `Draft ${draftId} is FROZEN and cannot be audited; /ve audit only applies to mutable drafts. Use \`/ve resume ${draftId} [instruction]\` to archive and derive a new draft.`,
      }
    }

    const synced = await syncManualEditUnlocked(draftDir, new Date())
    if (!synced.ok) {
      return synced
    }
    await tryEnsureRepoRoleLessons(repoRoot, options)
    const auditLessons = await readRoleLessons(repoRoot, 'audit-lead')
    const auditHealth = await inspectRepoLessonsHealth(repoRoot, 'audit-lead')
    const auditLayer2Health = auditHealth.layer2
    const intentAnnotations = await readIntentAnnotations(draftDir)
    const state = synced.state
    const versionTag = `v${String(state.revision).padStart(3, '0')}`
    const promptRel = `${veDraftReviewsDirRel(draftId)}/audit_prompt_${versionTag}.md`

    if (!readOnly) {
      const rendered = buildRevisableAuditPrompt(
        draftId,
        state,
        versionTag,
        maxRounds,
        auditLessons,
        intentAnnotations,
        auditLayer2Health,
      )
      await writeFileAtomic(join(repoRoot, promptRel), rendered, { mode: 0o600 })
      return {
        ok: true,
        promptPath: promptRel,
        readOnly: false,
        maxRounds,
        promptSha256: state.current_version_sha256,
        content: rendered,
        capturedManualEdit: synced.capturedManualEdit,
      }
    }

    const targetPromptPath = `${veDraftDirRel(draftId)}/${state.current_version_file}`
    const effectiveHash = state.current_version_sha256
    const template = loadBundledSeed('templates/prompt-audit-team.template.md', options?.startUrl)
    const auditBudgetWarning = formatLayer2BudgetWarning(auditLayer2Health)
    const intentBlockLines = formatAuthoritativeUserIntentBlock(
      draftId,
      state,
      intentAnnotations,
      '## [Authoritative User Intent & Prior Intent Annotations]',
    )
    const rendered = [
      `# External Read-Only Audit Team Lead Prompt (${draftId} / ${versionTag})`,
      '',
      `- draft_id: \`${draftId}\``,
      '- target_state: `DRAFT`',
      '- mode: `read-only`',
      `- max_rounds: \`${maxRounds}\``,
      `- target_prompt_path: \`${targetPromptPath}\``,
      `- prompt_sha256: \`${effectiveHash}\``,
      `- review_output_dir: \`${veDraftReviewsDirRel(draftId)}/\``,
      '',
      ...intentBlockLines,
      '',
      '## Review Protocol Guardrails (Strictly Read-Only Draft Audit)',
      '- Startup mandatory Layer 2 lessons self-check & curation gate (STRICT): BEFORE dispatching reviewers or starting external audit work, Audit Team Lead MUST inspect and curate its own Layer 2 `.memory/ve/lessons/roles/audit-lead/lessons.md` first (two-stage cross-session lifecycle; authority precedence: `CONSTITUTION.md > runtime redlines > frozen contract > Layer 2 lessons.md`; read the full file if truncated; back up to `.memory/ve/lessons/history/YYYYMMDD_HHMMSS_<rand4>_roles_audit-lead_lessons.md` before deleting/archiving any unreviewed, rejected, conflicting, or obsolete entries and keep it <= 10 KiB via `.memory/ve/lessons/roles/audit-lead/ARCHIVE.md`; personally adjudicate any `[PENDING PEER REVIEW — NOT ACTIVE / DO NOT APPLY]` entries from prior sessions in STARTUP GATE by marking valid items ONLY as `[同行同意: <reviewer> @ YYYY-MM-DD]` — NEVER jump directly to `[同行判定通过]`, as `ve_check_artifacts` auto-promotes agreed entries when `stage_6_finalize` passes — and do NOT apply pending or peer-agreed entries during this run; for any NEW/EDITED entries written in THIS session, mark ONLY `[待同行判定]` and NEVER self-sign `[同行同意]` or `[同行判定通过]` or spawn a same-session peer-review subagent; report every agreed/deleted Layer 2 lesson with rationale to the user at session end). NEVER touch other roles\' Layer 2 lessons or Layer 1 `.memory/ve/lessons/{ARCHIVE.md,03-lessons.stats.json,pending_global_backprop.jsonl}`.',
      `- Architectural user-intent deviation verification (STRICT — MUST run BEFORE audit conclusions): verify the draft against \`original_user_requirement\` (\`state.json.requirement\` / \`requirement_sha256\`) and all Foreman authorized intent-change annotations. If the draft deviates from the original user intent WITHOUT explicit user authorization, you MUST halt and ask the user for their true intent via \`verdict: "FIX_BEFORE_FREEZE"\`, \`stop_reason: "user_intent_deviation"\`, at least one \`OPEN\` \`P0\`/\`P1\` finding, and \`is_final_handoff: true\`. After receiving the user's clarification in \`--read-only\` mode, persist the clarification into the explicitly whitelisted \`.memory/ve/drafts/${draftId}/reviews/<review_id>-intent-clarification.md\` (while keeping \`versions/vNNN.md\`, \`state.json\`, and \`decisions.jsonl\` strictly read-only) so subsequent audit rounds and downstream \`impl-lead\` sessions can verify it.`,
      buildEngineeringAssumptionRedline('audit'),
      buildCodeCorrectnessOverTestsRedline('audit'),
      '- Mandatory `wait_agent` bounded loop discipline (STRICT): after dispatching reviewers, as long as any spawned reviewer is still running, Audit Lead MUST call `wait_agent` with single-call `timeout_ms <= 45_000` ms (recommended `30_000` ms; STRICTLY FORBIDDEN to pass `>= 60_000` ms, especially `300_000` / `600_000` ms); when `wait_agent` returns `{ timedOut: true }`, keep looping `wait_agent` until all running reviewers finish and MUST NEVER exit the current turn or interrupt the conversation prematurely (派发外审员后，只要仍有运行中的子代理未完成，必须循环调用 `wait_agent` 且单次 `timeout_ms <= 45_000` ms〔推荐 `30_000` ms，严禁 `>= 60_000` ms 尤其 `300_000`/`600_000` ms〕，返回 `{ timedOut: true }` 时继续循环等待直至全部完成，严禁主动退出当前轮次或中断对话).',
      '- No Lead self-investigation without subagents (STRICT): Audit Team Lead MUST NEVER self-investigate root causes without delegating to subagents in either regular audit or rework phases; always dispatch read-only review subagents for code/test inspection and root-cause verification.',
      '- Pre-existing / suspicious test & gate failure baseline pre-check, immediate disclosure, and read-only blocking closure (STRICT): in Round 1 blind review, delegate read-only review subagents to pre-run non-mutating read-only baseline checks locked in the draft DoD (e.g., target-package unit tests, typecheck, read-only linter, concrete-terms check, or read-only doc checks without `--write`; this read-only verification does NOT violate anti-recursion). STRICTLY FORBIDDEN to run `build`, `--write`/`--fix`, snapshot refresh, or side-effecting E2E commands (e.g., commands writing `.artifacts/*.png`); explicitly mark skipped commands as `NOT_RUN_SIDE_EFFECT` with rationale in the review report. Whenever dual review confirms any pre-existing or suspicious test/gate failure, immediately report the exact command, failing file:line, and whitelist ownership to the user (NEVER dismiss as legacy/unrelated). Because `--read-only` mode MUST NEVER modify `state.json` or draft versions, persist every unresolved whitelisted or out-of-whitelist/suspicious failure as a valid `P1 (status: "OPEN")` finding in `reviews/*.json` (automatically blocking `/ve freeze` via `ve_check_draft` Gate 3) with `verdict: "FIX_BEFORE_FREEZE"`, `stop_reason: "read_only_report"`, and `is_final_handoff: true` for user decision and `/ve resume`. NEVER approve `READY` until closed.',
      `- Exact \`--max-rounds N\` & read-only handoff semantics: \`--max-rounds ${maxRounds}\` is the strict upper bound on total dual-review rounds. When persisting new-protocol \`reviews/rev-<ts>-r<k>.json\`, ALWAYS populate all 5 required batch-tracking fields atomically: \`audit_batch_id\` (non-empty batch identifier), \`audit_mode: "read_only"\`, \`round\` (\`1 <= round <= ${maxRounds}\`), \`max_rounds: ${maxRounds}\`, and \`review_kind: "read_only_dual"\`. Because \`--read-only\` never edits draft files, handing off \`verdict: "FIX_BEFORE_FREEZE"\` with \`stop_reason: "read_only_report"\` (or \`stop_reason: "user_intent_deviation"\` for unauthorized user-intent deviation) and \`is_final_handoff: true\` is expected whenever confirmed defects exist.`,
      '- Step 1 — Independent blind review + mandatory swapped-focus blind review with tool-call-level Pass 1 / Pass 2 physical separation (with Fail-Closed small-document single-round rule): dispatch 2 read-only reviewers with distinct focuses for Pass 1 independent blind review (交叉盲审) without seeing each other\'s conclusions. Tool-call-level Pass 1 / Pass 2 physical separation (STRICT): unless the Fail-Closed small-document single-round exemption holds, the initial concurrent `subagent` dispatch for Pass 1 MUST contain ONLY each reviewer\'s single Pass 1 Focus — STRICTLY FORBIDDEN to merge, append, embed, or preview Pass 2 (swapped-focus) instructions inside the Pass 1 `subagent` prompt (never collapse Pass 1 + Pass 2 into two subsections of a single turn). Regardless of whether Pass 1 finds any defects (无论首轮是否审出问题), first collect BOTH reviewers\' complete Pass 1 reports via `wait_agent` (`timeout_ms <= 45_000` ms), THEN concurrently call `send_message` to the same 2 reviewers to dispatch Pass 2 (their single swapped Focus, 交叉互换 Focus) in a separate tool/message round (still without seeing each other\'s conclusions). Small-document Fail-Closed single-round exception: ONLY when the entire target draft document (`versions/vNNN.md`) is `≤ 120 lines` AND does not add/refactor multi-stage state machines, permission matrices, or complex A/B comparison contracts (NEVER exempt Focus swap based on a small local diff or partial rework excerpt!), the 2 reviewers may each independently blind-review the full document in 1 round without splitting Focus (recording quantitative evidence); otherwise Fail-Closed to dual-Focus + mandatory swapped-focus two-round blind review.',
      '- Step 2 — Pass 3 mandatory bidirectional concurrent cross-examination for confirmed findings (STRICT): after both original-focus and swapped-focus blind reviews complete, whenever EITHER reviewer reports any defect (any P0/P1/P2) or any disagreement/open question exists, Lead MUST concurrently call `send_message` to BOTH reviewer A and reviewer B exchanging each other\'s complete findings list for bidirectional cross-examination (交叉盘问 / 交叉确认) — STRICTLY FORBIDDEN to send a one-sided `send_message` to only one reviewer for spot-checking — so every adopted or persisted finding is independently detected by both reviewers or confirmed by both reviewers via cross-examination.',
      `- Strict read-only boundary, two-layer lessons whitelist & downstream closure ownership: \`--read-only\` audit is STRICTLY READ-ONLY on repository source code, draft versions (\`versions/vNNN.md\`), \`state.json\`, \`decisions.jsonl\`, \`.memory/ve/prompts/\`, \`CONSTITUTION.md\`, global \`~/.veh/ve/\`, Layer 1 \`.memory/ve/lessons/{pending_global_backprop.jsonl,03-lessons.stats.json,ARCHIVE.md}\`, and other roles' Layer 2 lessons (\`.memory/ve/lessons/roles/foreman/\`, \`.memory/ve/lessons/roles/impl-lead/\` — NEVER overreach to edit, delete, or archive other roles' existing lessons). Under \`.memory/ve/drafts/${draftId}/reviews/\`, \`--read-only\` audit MAY write review reports (\`reviews/rev-*.{md,json}\`) and user-intent clarification notes (\`reviews/<review_id>-intent-clarification.md\`). Under \`.memory/ve/\`, Audit Team Lead has full autonomous authority over Layer 2 \`.memory/ve/lessons/roles/audit-lead/{lessons.md,ARCHIVE.md}\` (back up to \`.memory/ve/lessons/history/YYYYMMDD_HHMMSS_<rand4>_roles_audit-lead_<file>\` before editing: absorb, revise, merge, prune/delete, and archive without waiting for other roles), and ONLY Layer 1 \`.memory/ve/lessons/03-lessons.md\` (with pre-write backup to \`.memory/ve/lessons/history/YYYYMMDD_HHMMSS_<rand4>_03-lessons.md\`) is whitelisted for appending detailed cross-role repo-local lessons to Foreman. Whenever this read-only audit confirms any draft defect, before closing out Audit Lead MUST summarize complete, detailed repo-local lessons (no \`≤ 15\` / \`≤ 400B\` / 宁缺毋滥 cap; include full context, root cause, actionable improvement, and document links to \`draft_id\`, \`reviews/<review_id>.md\`, and \`versions/vNNN.md\`), back up to \`.memory/ve/lessons/history/\`, and serially append cross-role feedback to Layer 1 \`.memory/ve/lessons/03-lessons.md\` for Foreman while updating Layer 2 \`.memory/ve/lessons/roles/audit-lead/lessons.md\`. All subsequent draft fixes, original-2-reviewer fix re-review (原 2 位审员复审), and zero-prior-findings independent swapped-focus blind review (clean Initial Review with zero defects and zero draft edits, or terminal-round original-2 Re-review closure; 严禁注入任何此前审查出的问题上下文, 严禁向新一轮盲审员提及团队 Lead 修正过的内容或历史修改脉络, 除 Focus 划分本身外严禁额外限制审查重点) belong downstream to \`/ve resume ${draftId}\` or default revisable \`/ve run audit ${draftId} --max-rounds ${DEFAULT_AUDIT_MAX_ROUNDS}\`.`,
      `- Final closure & \`/tmp/\` report handoff: when the audit concludes with \`verdict: "READY"\` (and \`ve_check_draft\` passes), \`verdict: "FIX_BEFORE_FREEZE"\`, or post-completion rework, in addition to chat text and \`.memory/\` review artifacts, you MUST write the complete final response work report to a local \`/tmp/\` \`.md\` file (e.g., \`/tmp/ve-audit-report-${draftId}.md\`) and include a clickable local file path link (NEVER use \`file://\`), plus the exact copy-pasteable next-step commands block below — on \`READY\` closure, ALWAYS output standalone fenced \`/ve freeze ${draftId}\` (\`[Current session]\`) AND post-freeze \`/ve run impl ${draftId}\` (\`[Separate new session]\`) with zero optional bracket placeholders (NEVER launch Implementation Team Lead from this audit session).`,
      `- Post-completion rework protocol (完结后外部反馈返工流程): if the user brings external findings after read-only audit completion, (a) independently verify each claim against the draft and real repo code/docs, separating \`Confirmed\` vs \`False Positive\`; (b) if the draft is \`FROZEN\`, hard-block in-place edits or new \`reviews/\` files and direct the user with the standalone fenced \`/ve resume ${draftId}\` and \`/ve run impl ${draftId}\` commands below (\`FROZEN -> SUPERSEDED\`), and on \`Confirmed\` defects still interrogate the original 2 reviewers first (先质问此前通过审查的原双审子代理排查漏检根因；禁止此步新开审查子代理替代质问) and record the rework lesson; (c) on mutable drafts (keeping \`versions/vNNN.md\`, \`state.json\`, \`decisions.jsonl\` strictly read-only and never overwriting historical \`reviews/\`), if all findings are \`False Positive\`, persist ONLY a Markdown report \`reviews/<review_id>-rework-<n>.md\` and NEVER create a new \`reviews/*.json\`; if \`Confirmed\` defects exist, FIRST interrogate the original 2 reviewers who previously approved the draft to diagnose why they missed the defect (先质问此前通过审查的原双审子代理排查漏检根因；禁止此步新开审查子代理替代质问；仅原审员会话不可恢复/已销毁等不可抗力时允许 Fail-Closed 兜底并记录无法复用理由与附完整蓝图上下文) and collect their miss-cause report, then persist non-overwriting \`reviews/<review_id>-rework-<n>.md\` + \`.json\` (\`verdict: "FIX_BEFORE_FREEZE"\`) and run \`ve_check_draft\`; (d) back up to \`.memory/ve/lessons/history/\`, autonomously distill Audit miss-cause lessons into Layer 2 \`.memory/ve/lessons/roles/audit-lead/lessons.md\`, and append detailed cross-role post-rework lessons (with context and links to \`draft_id\`, \`reviews/<review_id>.md\`, \`versions/vNNN.md\`) to Layer 1 \`.memory/ve/lessons/03-lessons.md\` for Foreman; (e) write the complete final rework response work report to a local \`/tmp/\` \`.md\` file (e.g., \`/tmp/ve-audit-report-${draftId}-rework.md\`) and provide a clickable local file path link (NEVER use \`file://\`), plus the exact standalone fenced next-step commands block below.`,
      '',
      formatNextExecutableCommands('audit_ready', {
        draftId,
        heading: '### Next Executable Commands (When Verdict Is `READY`)',
      }),
      '',
      formatNextExecutableCommands('audit_read_only_fix', {
        draftId,
        heading: '### Next Executable Commands (When Verdict Is `FIX_BEFORE_FREEZE`)',
      }),
      '',
      formatNextExecutableCommands('audit_frozen_blocked', {
        draftId,
        heading: '### Next Executable Commands (If Draft Is Already `FROZEN` During Post-Completion Rework)',
      }),
      '',
      template,
      '',
      formatRoleLessonsSection(auditLessons),
      ...(auditBudgetWarning !== null ? ['', auditBudgetWarning] : []),
    ].join('\n')

    await writeFileAtomic(join(repoRoot, promptRel), rendered, { mode: 0o600 })
    return {
      ok: true,
      promptPath: promptRel,
      readOnly: true,
      maxRounds,
      promptSha256: effectiveHash,
      content: rendered,
      capturedManualEdit: synced.capturedManualEdit,
    }
  })
}

type ResolveReviewPathResult =
  | { readonly kind: 'ok'; readonly absPath: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'error'; readonly error: string }

function relativePathInsideRoot(rootDir: string, candidatePath: string): string | null {
  const rel = relative(rootDir, candidatePath).replaceAll('\\', '/')
  if (rel.length === 0 || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    return null
  }
  return rel
}

/**
 * Resolve an optional external review JSON path from user input with repository-root
 * containment checks, non-following per-segment `lstat` symlink rejection, and
 * leaf `realpath` secondary containment verification.
 *
 * @param repoRoot - Absolute repository root path.
 * @param draftDir - Absolute draft directory path.
 * @param target - User-supplied path or revision instruction.
 * @returns Three-state resolution result (`ok`, `none`, or Fail-Closed `error`).
 */
async function resolveReviewJsonPath(
  repoRoot: string,
  draftDir: string,
  target: string,
): Promise<ResolveReviewPathResult> {
  if (target.includes('\0')) {
    return { kind: 'error', error: 'Invalid review JSON path: NUL byte is forbidden.' }
  }
  if (!target.endsWith('.json')) {
    return { kind: 'none' }
  }

  const lexicalRepoRoot = resolve(repoRoot)
  const canonicalRepoRoot = await realpath(lexicalRepoRoot)

  const relCandidates: string[] = []
  if (isAbsolute(target)) {
    const resolvedTarget = resolve(target)
    const rel = relativePathInsideRoot(lexicalRepoRoot, resolvedTarget)
      ?? relativePathInsideRoot(canonicalRepoRoot, resolvedTarget)
    if (rel === null) {
      return { kind: 'error', error: `Review JSON path escapes repository root: ${target}` }
    }
    relCandidates.push(rel)
  } else {
    for (const candidate of [resolve(lexicalRepoRoot, target), resolve(draftDir, target)]) {
      const rel = relativePathInsideRoot(lexicalRepoRoot, candidate)
        ?? relativePathInsideRoot(canonicalRepoRoot, candidate)
      if (rel !== null && !relCandidates.includes(rel)) {
        relCandidates.push(rel)
      }
    }
    if (relCandidates.length === 0) {
      return { kind: 'error', error: `Review JSON path escapes repository root: ${target}` }
    }
  }

  for (const relPath of relCandidates) {
    const segments = relPath.split('/').filter(segment => segment.length > 0)
    let current = canonicalRepoRoot
    let missing = false
    for (const [i, seg] of segments.entries()) {
      current = join(current, seg)
      let stats
      try {
        stats = await lstat(current)
      } catch {
        missing = true
        break
      }
      if (stats.isSymbolicLink()) {
        return { kind: 'error', error: `Review JSON path must not traverse or target a symlink: ${target}` }
      }
      const isLeaf = i === segments.length - 1
      if (!isLeaf && !stats.isDirectory()) {
        return { kind: 'error', error: `Review JSON path has non-directory parent segment: ${target}` }
      }
      if (isLeaf && !stats.isFile()) {
        return { kind: 'error', error: `Review JSON path must be a regular file: ${target}` }
      }
    }
    if (missing) {
      continue
    }
    return { kind: 'ok', absPath: current }
  }

  return { kind: 'none' }
}

async function loadAndValidateExternalReview(
  reviewAbsPath: string,
  targetLabel: string,
  draftId: string,
  existing: DraftState,
): Promise<{ readonly ok: true; readonly review: ExternalReviewRecord } | { readonly ok: false; readonly error: string }> {
  const rawReview = await readFile(reviewAbsPath, 'utf8')
  let parsedRaw: unknown
  try {
    parsedRaw = JSON.parse(rawReview)
  } catch {
    return { ok: false, error: `Invalid review JSON syntax in ${targetLabel}.` }
  }
  const validated = validateExternalReviewRecord(parsedRaw, targetLabel)
  if (!validated.ok) {
    return { ok: false, error: `Invalid review schema: ${validated.errors.join('; ')}` }
  }
  const review = validated.record
  if (review.draft_id !== draftId) {
    return {
      ok: false,
      error: `Review draft_id mismatch: expected ${draftId}, got ${review.draft_id}.`,
    }
  }
  if (!isSafeDraftId(review.review_id)) {
    return {
      ok: false,
      error: `Invalid review_id: ${review.review_id}`,
    }
  }

  const expectedHash = resolveEffectivePromptHash(existing)
  if (
    review.verdict === 'PROMPT_HASH_MISMATCH'
    || !review.start_sha256_verified
    || !review.end_sha256_verified
    || review.prompt_sha256 !== expectedHash
  ) {
    return {
      ok: false,
      error: `PROMPT_HASH_MISMATCH: review ${review.review_id} hash does not match draft ${draftId} (${expectedHash}).`,
    }
  }

  return { ok: true, review }
}

function resolveArchiveExportRelPath(repoRoot: string, draftId: string, shortSha: string): string {
  const baseRel = veArchivedPromptRel(`${draftId}_superseded_${shortSha}.md`)
  if (!existsSync(join(repoRoot, baseRel))) {
    return baseRel
  }
  let suffix = 2
  while (existsSync(join(repoRoot, veArchivedPromptRel(`${draftId}_superseded_${shortSha}_${suffix}.md`)))) {
    suffix += 1
  }
  return veArchivedPromptRel(`${draftId}_superseded_${shortSha}_${suffix}.md`)
}

async function supersedeFrozenDraftUnlocked(
  repoRoot: string,
  draftDir: string,
  existing: DraftState,
  opts: {
    readonly now: Date
    readonly attachmentHashes?: readonly string[]
    readonly newContent?: string
    readonly revisionInstruction?: string
    readonly review?: ExternalReviewRecord
    readonly env?: NodeJS.ProcessEnv
  },
): Promise<DraftResumeResult> {
  const expectedHash = resolveEffectivePromptHash(existing)
  const shortSha = expectedHash.slice(0, 8)
  const archivedRel = resolveArchiveExportRelPath(repoRoot, existing.draft_id, shortSha)
  const exportAbs = existing.frozen_export_path !== null
    ? join(repoRoot, existing.frozen_export_path)
    : null
  let archivedContent: string
  if (exportAbs !== null && existsSync(exportAbs)) {
    archivedContent = await readFile(exportAbs, 'utf8')
  } else {
    const fallbackPath = join(draftDir, existing.current_version_file)
    if (!existsSync(fallbackPath)) {
      return {
        ok: false,
        error: `Draft version file missing on disk: ${existing.current_version_file}`,
      }
    }
    archivedContent = await readFile(fallbackPath, 'utf8')
  }
  await writeFileAtomic(join(repoRoot, archivedRel), archivedContent, { mode: 0o600 })
  if (exportAbs !== null) {
    await rm(exportAbs, { force: true })
  }

  const strippedBody = stripFrozenProof(archivedContent)
  const initialContent = opts.newContent !== undefined
    ? opts.newContent
    : opts.revisionInstruction !== undefined
      ? `${strippedBody.trimEnd()}\n\n<!-- Revision note: ${opts.revisionInstruction} -->\n`
      : strippedBody

  const derived = await createDraft(repoRoot, existing.requirement, {
    attachmentHashes: Array.from(new Set([...existing.attachment_hashes, ...(opts.attachmentHashes ?? [])])),
    basisHashes: existing.frozen_basis_hashes,
    basisStatus: existing.basis_status,
    effectiveLessonsSha256: existing.effective_lessons_sha256,
    templateSha256: existing.template_sha256,
    headSha: existing.head_sha,
    now: opts.now,
    initialContent,
    parentDraftId: existing.draft_id,
    ...(opts.env === undefined ? {} : { env: opts.env }),
  })

  const derivedDir = getDraftDir(repoRoot, derived.draft_id)
  if (opts.review !== undefined) {
    await writeFileAtomic(
      join(derivedDir, 'reviews', `${opts.review.review_id}.json`),
      `${JSON.stringify(opts.review, null, 2)}\n`,
      { mode: 0o600 },
    )
  }

  // Carry over decisions.jsonl and deterministically migrate read-only intent clarifications
  // from reviews/*-intent-clarification.md so the intent clarification chain never breaks on supersede.
  const inheritedDecisionLines: string[] = []
  const existingDecisionIds = new Set<string>()
  const sourceDecisionsPath = join(draftDir, 'decisions.jsonl')
  const rawSourceDecisions = await tryReadRegularFileUtf8(sourceDecisionsPath)
  if (rawSourceDecisions !== null) {
    for (const line of rawSourceDecisions.replaceAll('\r\n', '\n').split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      inheritedDecisionLines.push(trimmed)
      const parsed = parseJsonSafe(trimmed, sourceDecisionsPath)
      if (parsed.ok && isPlainRecord(parsed.value) && typeof parsed.value.id === 'string' && parsed.value.id.trim().length > 0) {
        existingDecisionIds.add(parsed.value.id.trim())
      }
    }
  }
  const sourceReviewsDir = join(draftDir, 'reviews')
  const sourceReviewNames = await tryReadDirectoryNames(sourceReviewsDir)
  if (sourceReviewNames !== null) {
    const clarificationFiles = sourceReviewNames
      .filter(name => name.endsWith('-intent-clarification.md'))
      .sort((a, b) => a.localeCompare(b))
    for (const name of clarificationFiles) {
      const migratedId = `migrated-${name}`
      if (existingDecisionIds.has(migratedId)) continue
      const rawContent = await tryReadRegularFileUtf8(join(sourceReviewsDir, name))
      if (rawContent === null) continue
      const content = rawContent.trim()
      if (content.length === 0) continue
      existingDecisionIds.add(migratedId)
      inheritedDecisionLines.push(JSON.stringify({
        id: migratedId,
        category: 'intent_clarification',
        summary: content,
        timestamp: opts.now.toISOString(),
      }))
    }
  }
  if (inheritedDecisionLines.length > 0) {
    await writeFileAtomic(
      join(derivedDir, 'decisions.jsonl'),
      `${inheritedDecisionLines.join('\n')}\n`,
      { mode: 0o600 },
    )
  }

  const supersededOld: DraftState = {
    ...existing,
    status: 'SUPERSEDED',
    superseded_by: derived.draft_id,
    archived_export_path: archivedRel,
    updated_at: opts.now.toISOString(),
  }
  await writeDraftState(draftDir, supersededOld)

  return {
    ok: true,
    state: derived,
    capturedManualEdit: false,
    supersededFrom: existing.draft_id,
    archivedExportPath: archivedRel,
    ...(opts.review === undefined ? {} : { importedReviewId: opts.review.review_id }),
  }
}

function hasValidBasisOverrideAck(
  state: DraftState,
  currentBasisHashes: Readonly<Record<string, string>>,
): boolean {
  const ack: unknown = state.basis_override_ack
  return (
    isPlainRecord(ack)
    && ack.acknowledged === true
    && ack.acknowledged_by === 'user'
    && isStringRecord(ack.current_basis_hashes)
    && hashMapsEqual(ack.current_basis_hashes, currentBasisHashes)
  )
}

/**
 * Resume or revise a foreman draft (`/ve resume <draft_id> [instruction]`):
 * - Rejects terminal statuses (`SUPERSEDED` / `CLOSED`) Fail-Closed.
 * - Pre-validates non-empty `instruction` for external review JSON path safety,
 *   missing single-token `.json` paths, and `ExternalReviewRecord` hash/schema
 *   strictly before any archive, derivation, or disk write.
 * - Archives and derives a new mutable draft when resuming a `FROZEN` draft.
 * - Captures manual edits on mutable drafts, deduplicates/merges attachment hashes
 *   across every mutable success branch, imports external reviews, or appends
 *   `<!-- Revision note: ... -->` into a new immutable version.
 *
 * @param repoRoot - Absolute repository root path.
 * @param draftId - Target draft identifier.
 * @param options - Optional revision instruction, replacement content, attachment hashes, clock, and env.
 * @returns Resumed, revised, or newly derived draft state, or a Fail-Closed error result.
 */
export async function resumeDraft(
  repoRoot: string,
  draftId: string,
  options?: {
    readonly instruction?: string
    readonly newContent?: string
    readonly attachmentHashes?: readonly string[]
    readonly now?: Date
    readonly env?: NodeJS.ProcessEnv
  },
): Promise<DraftResumeResult> {
  const now = options?.now ?? new Date()
  const draftDir = getDraftDir(repoRoot, draftId)
  if (!existsSync(join(draftDir, 'state.json'))) {
    return { ok: false, error: `Draft not found: ${draftId}` }
  }

  const rawResult = await withDraftLock(draftDir, async (): Promise<DraftResumeResult> => {
    const loaded = await readDraftStateUnlocked(draftDir)
    if (!loaded.ok) {
      return { ok: false, error: `Invalid draft state: ${loaded.errors.join('; ')}` }
    }
    const existing = loaded.value
    if (existing.status !== 'FROZEN' && !MUTABLE_DRAFT_STATUSES.has(existing.status)) {
      return {
        ok: false,
        error: `Draft ${draftId} is in terminal status ${existing.status} and cannot be resumed.`,
      }
    }

    const trimmedInstruction = options?.instruction?.trim() ?? ''

    if (trimmedInstruction.length === 0) {
      if (existing.status === 'FROZEN') {
        return supersedeFrozenDraftUnlocked(repoRoot, draftDir, existing, {
          now,
          ...(options?.attachmentHashes === undefined ? {} : { attachmentHashes: options.attachmentHashes }),
          ...(options?.newContent === undefined ? {} : { newContent: options.newContent }),
          ...(options?.env === undefined ? {} : { env: options.env }),
        })
      }
      const synced = await syncManualEditUnlocked(draftDir, now)
      if (!synced.ok) {
        return synced
      }
      const baseState = synced.state
      const incomingHashes = options?.attachmentHashes ?? []
      const mergedHashes = Array.from(new Set([...baseState.attachment_hashes, ...incomingHashes]))
      if (options?.newContent !== undefined) {
        const written = await writeNextVersionUnlocked(draftDir, baseState.revision, options.newContent)
        if (!written.ok) {
          return written
        }
        const nextState: DraftState = {
          ...baseState,
          status: 'DRAFTING',
          revision: written.revision,
          current_version_file: written.file,
          current_version_sha256: written.sha256,
          attachment_hashes: mergedHashes,
          updated_at: now.toISOString(),
        }
        await writeDraftState(draftDir, nextState)
        return { ok: true, state: nextState, capturedManualEdit: synced.capturedManualEdit }
      }
      if (incomingHashes.length === 0) {
        return { ok: true, state: baseState, capturedManualEdit: synced.capturedManualEdit }
      }
      const nextState: DraftState = {
        ...baseState,
        attachment_hashes: mergedHashes,
        updated_at: now.toISOString(),
      }
      await writeDraftState(draftDir, nextState)
      return { ok: true, state: nextState, capturedManualEdit: synced.capturedManualEdit }
    }

    const resolvedReview = await resolveReviewJsonPath(repoRoot, draftDir, trimmedInstruction)
    if (resolvedReview.kind === 'error') {
      return { ok: false, error: resolvedReview.error }
    }

    if (resolvedReview.kind === 'ok') {
      const validated = await loadAndValidateExternalReview(resolvedReview.absPath, trimmedInstruction, draftId, existing)
      if (!validated.ok) {
        return validated
      }
      const { review } = validated

      if (existing.status === 'FROZEN') {
        return supersedeFrozenDraftUnlocked(repoRoot, draftDir, existing, {
          now,
          ...(options?.attachmentHashes === undefined ? {} : { attachmentHashes: options.attachmentHashes }),
          ...(options?.newContent === undefined ? {} : { newContent: options.newContent }),
          ...(options?.env === undefined ? {} : { env: options.env }),
          review,
        })
      }

      const synced = await syncManualEditUnlocked(draftDir, now)
      if (!synced.ok) {
        return synced
      }

      let nextState: DraftState = {
        ...synced.state,
        status: 'EXTERNAL_REVIEW',
        attachment_hashes: Array.from(new Set([...synced.state.attachment_hashes, ...(options?.attachmentHashes ?? [])])),
        updated_at: now.toISOString(),
      }

      if (options?.newContent !== undefined) {
        const written = await writeNextVersionUnlocked(draftDir, nextState.revision, options.newContent)
        if (!written.ok) {
          return written
        }
        nextState = {
          ...nextState,
          revision: written.revision,
          current_version_file: written.file,
          current_version_sha256: written.sha256,
        }
      }

      await writeFileAtomic(
        join(draftDir, 'reviews', `${review.review_id}.json`),
        `${JSON.stringify(review, null, 2)}\n`,
        { mode: 0o600 },
      )
      await writeDraftState(draftDir, nextState)
      return {
        ok: true,
        state: nextState,
        capturedManualEdit: synced.capturedManualEdit,
        importedReviewId: review.review_id,
      }
    }

    if (!/\s/u.test(trimmedInstruction) && trimmedInstruction.endsWith('.json')) {
      return { ok: false, error: `Review JSON file not found: ${trimmedInstruction}` }
    }

    if (existing.status === 'FROZEN') {
      return supersedeFrozenDraftUnlocked(repoRoot, draftDir, existing, {
        now,
        ...(options?.attachmentHashes === undefined ? {} : { attachmentHashes: options.attachmentHashes }),
        ...(options?.newContent === undefined ? {} : { newContent: options.newContent }),
        ...(options?.env === undefined ? {} : { env: options.env }),
        revisionInstruction: trimmedInstruction,
      })
    }

    const synced = await syncManualEditUnlocked(draftDir, now)
    if (!synced.ok) {
      return synced
    }
    const baseState = synced.state
    const prevContent = await readFile(join(draftDir, baseState.current_version_file), 'utf8')
    const nextContent = options?.newContent ?? `${prevContent.trimEnd()}\n\n<!-- Revision note: ${trimmedInstruction} -->\n`
    const written = await writeNextVersionUnlocked(draftDir, baseState.revision, nextContent)
    if (!written.ok) {
      return written
    }

    const nextState: DraftState = {
      ...baseState,
      status: 'DRAFTING',
      revision: written.revision,
      current_version_file: written.file,
      current_version_sha256: written.sha256,
      attachment_hashes: Array.from(new Set([...baseState.attachment_hashes, ...(options?.attachmentHashes ?? [])])),
      updated_at: now.toISOString(),
    }
    await writeDraftState(draftDir, nextState)
    return { ok: true, state: nextState, capturedManualEdit: synced.capturedManualEdit }
  })

  if (!rawResult.ok) {
    return rawResult
  }

  const currentBasisHashes = await computeBasisHashes(repoRoot, options?.env)
  const driftedBasisFiles = diffHashMapKeys(rawResult.state.frozen_basis_hashes, currentBasisHashes)
  const basisStale = (rawResult.state.basis_status === 'BASIS_STALE' || driftedBasisFiles.length > 0)
    && !hasValidBasisOverrideAck(rawResult.state, currentBasisHashes)

  return {
    ...rawResult,
    basisStale,
    driftedBasisFiles,
    currentBasisHashes,
  }
}

function deriveReviewSourceLabel(raw: unknown, index: number): string {
  if (isPlainRecord(raw) && typeof raw.review_id === 'string' && raw.review_id.trim().length > 0) {
    return raw.review_id
  }
  return `reviews[${index}]`
}

function evaluateGate3(
  state: DraftState,
  entries: readonly DraftReviewEntry[],
  failures: string[],
): void {
  const validReviews: { readonly sourceLabel: string; readonly record: ExternalReviewRecord }[] = []

  // Step 1: Malformed JSON, invalid schema, or cross-round audit batch violations fail unconditionally
  for (const entry of entries) {
    if (!entry.ok) {
      failures.push(`Gate 3 failed: ${entry.error}`)
      continue
    }
    const validated = validateExternalReviewRecord(entry.raw, entry.sourceLabel)
    if (!validated.ok) {
      for (const err of validated.errors) {
        failures.push(`Gate 3 failed: invalid review schema (${err})`)
      }
      continue
    }
    validReviews.push({ sourceLabel: entry.sourceLabel, record: validated.record })
  }

  const batchViolations = validateExternalReviewBatches(validReviews, {
    currentVersionSha256: state.current_version_sha256,
  })
  for (const violation of batchViolations) {
    failures.push(`Gate 3 failed: ${violation.message}`)
  }

  // Step 2: Conservative union strictly scoped to reviews targeting the current draft version.
  // Historical reviews on older versions never block a newer draft version or `/ve freeze`.
  const currentReviews = validReviews.filter(r => r.record.prompt_sha256 === state.current_version_sha256)
  for (const { sourceLabel, record } of currentReviews) {
    if (
      record.verdict === 'PROMPT_HASH_MISMATCH'
      || !record.start_sha256_verified
      || !record.end_sha256_verified
    ) {
      failures.push(
        `Gate 3 failed: review ${sourceLabel} for current version failed hash verification (verdict=${record.verdict}, start=${String(record.start_sha256_verified)}, end=${String(record.end_sha256_verified)}).`,
      )
    }
    if (record.stop_reason === 'user_intent_deviation') {
      failures.push(
        `Gate 3 failed: review ${sourceLabel} reported blocking user_intent_deviation (unauthorized deviation from original user intent; resolve with user clarification, persist intent_clarification annotation, increment to versions/v(NNN+1).md, and re-audit to READY).`,
      )
    }
    for (const finding of record.findings) {
      if (finding.status === 'NEEDS_RECONFIRM') {
        failures.push(`Gate 3 failed: finding ${finding.finding_id} in ${sourceLabel} is NEEDS_RECONFIRM.`)
      } else if (
        (finding.severity === 'P0' || finding.severity === 'P1')
        && finding.status !== 'FIXED'
        && finding.status !== 'REJECTED'
      ) {
        failures.push(`Gate 3 failed: blocking ${finding.severity} finding ${finding.finding_id} in ${sourceLabel} is ${finding.status}.`)
      }
    }
  }
}

function evaluateFreezeGatesFromEntries(
  state: DraftState,
  content: string,
  reviewEntries: readonly DraftReviewEntry[],
  currentBasisHashes?: Readonly<Record<string, string>>,
): FreezeGateResult {
  const failures: string[] = []

  // Draft execution guard: forbid top-level copy-paste headers in unfrozen drafts
  const copyPasteHits = findTopLevelCopyPasteHeaders(content)
  if (copyPasteHits.length > 0) {
    const preview = copyPasteHits
      .slice(0, 3)
      .map(hit => `L${hit.line}: ${hit.text.slice(0, 60)}`)
      .join('; ')
    const more = copyPasteHits.length > 3 ? ` (+${copyPasteHits.length - 3} more)` : ''
    failures.push(`Draft execution guard failed: copy-paste header is forbidden in unfrozen drafts (${preview}${more}).`)
  }

  // Draft execution guard: forbid prose VE_FROZEN_PROOF markers in executable body & invalid design summary tail
  const rawCanonical = stripDraftHeaderLines(content)
  const { executableBody: splitBody, designSummary } = splitFrozenBodyAndSummary(rawCanonical)
  const executableBody = unwrapDraftContractFence(splitBody)
  const forbiddenProofHits = findForbiddenFrozenProofMarkers(executableBody)
  if (forbiddenProofHits.length > 0) {
    const preview = forbiddenProofHits
      .slice(0, 5)
      .map(hit => `L${hit.line}: ${hit.marker}`)
      .join('; ')
    const more = forbiddenProofHits.length > 5 ? ` (+${forbiddenProofHits.length - 5} more)` : ''
    failures.push(`Draft execution guard failed: forbidden VE_FROZEN_PROOF marker in draft body (${preview}${more}).`)
  }
  if (designSummary !== null) {
    const summaryValidation = validateFrozenSummaryTail(designSummary)
    if (!summaryValidation.ok) {
      failures.push(`Draft execution guard failed: invalid design summary section (${summaryValidation.reason}).`)
    }
  }

  // Gate 1: Zero unresolved <...> placeholders
  const placeholderHits = findUnresolvedPlaceholders(content)
  if (placeholderHits.length > 0) {
    const preview = placeholderHits
      .slice(0, 5)
      .map(hit => `L${hit.line}: ${hit.token}`)
      .join('; ')
    const more = placeholderHits.length > 5 ? ` (+${placeholderHits.length - 5} more)` : ''
    failures.push(`Gate 1 failed: unresolved <...> placeholder remains in draft (${preview}${more}).`)
  }

  // Gate 2: Zero open blockers
  if (state.open_blockers.length > 0) {
    const preview = state.open_blockers
      .slice(0, 3)
      .map(blocker => blocker.trim().slice(0, 80))
      .join('; ')
    const more = state.open_blockers.length > 3 ? ` (+${state.open_blockers.length - 3} more)` : ''
    failures.push(`Gate 2 failed: ${state.open_blockers.length} open blocker(s) remain (${preview}${more}).`)
  }

  // Gate 3: Schema-validated reviews, NEEDS_RECONFIRM, current-version union & multi-round closure
  evaluateGate3(state, reviewEntries, failures)

  // Gate 4: Core sections complete (structured headings only)
  const headings = extractStructuredSectionHeadings(content)
  const headingsPreview = headings.length > 0
    ? `${headings.slice(0, 8).join(', ')}${headings.length > 8 ? ` (+${headings.length - 8} more)` : ''}`
    : 'none'
  for (const section of REQUIRED_SECTIONS) {
    if (!headings.some(heading => section.matches(heading))) {
      failures.push(`Gate 4 failed: missing required section (${section.label}; detected headings: ${headingsPreview}).`)
    }
  }

  // Gate 5: effective_lessons_sha256 & template_sha256 present and valid
  if (state.effective_lessons_sha256 === null || !SHA256_PATTERN.test(state.effective_lessons_sha256)) {
    failures.push('Gate 5 failed: missing or invalid effective_lessons_sha256.')
  }
  if (state.template_sha256 === null || !SHA256_PATTERN.test(state.template_sha256)) {
    failures.push('Gate 5 failed: missing or invalid template_sha256.')
  }

  // Gate 6: Prompt consistency check
  const actualContentSha = sha256Hex(content)
  if (content.trim().length === 0 || actualContentSha !== state.current_version_sha256) {
    const detail = content.trim().length === 0
      ? 'content is empty'
      : `expected ${state.current_version_sha256.slice(0, 12)}, got ${actualContentSha.slice(0, 12)}`
    failures.push(`Gate 6 failed: draft version content does not match state.current_version_sha256 (${detail}).`)
  }

  // Gate 7: Basis freshness or exact freeze-time basis_override_ack match
  const effectiveBasis = currentBasisHashes ?? state.frozen_basis_hashes
  const driftedKeys = diffHashMapKeys(state.frozen_basis_hashes, effectiveBasis)
  const basisStale = state.basis_status === 'BASIS_STALE' || driftedKeys.length > 0
  if (basisStale && !hasValidBasisOverrideAck(state, effectiveBasis)) {
    const driftDetail = driftedKeys.length > 0
      ? `drifted basis: ${driftedKeys.join(', ')}`
      : 'status=BASIS_STALE'
    failures.push(`Gate 7 failed: BASIS_STALE requires a valid user basis_override_ack matching freeze-time basis hashes (${driftDetail}).`)
  }

  return { ok: failures.length === 0, failures }
}

/**
 * Evaluate all 7 mandatory freeze gates on a draft version and its reviews.
 *
 * Gates:
 * 1. Zero unresolved `<...>` placeholders.
 * 2. Zero open blockers.
 * 3. All external review JSONs valid against schema, zero `NEEDS_RECONFIRM`, and P0/P1 findings closed.
 * 4. Core sections present (Goals, Non-Goals, Whitelist, Oracle, DoD).
 * 5. Valid `effective_lessons_sha256` and `template_sha256`.
 * 6. Prompt content hash consistency with `state.current_version_sha256`.
 * 7. Fresh basis or `basis_override_ack` (`acknowledged === true`, `acknowledged_by === 'user'`,
 *    and `current_basis_hashes` matching measured freeze-time hashes).
 *
 * @param state - Draft state record.
 * @param content - Current draft version markdown content.
 * @param reviews - Loaded external review records for this draft.
 * @param currentBasisHashes - Measured basis hashes at freeze instant.
 * @returns Gate evaluation result listing every failure reason.
 */
export function evaluateFreezeGates(
  state: DraftState,
  content: string,
  reviews: readonly ExternalReviewRecord[],
  currentBasisHashes?: Readonly<Record<string, string>>,
): FreezeGateResult {
  const entries: DraftReviewEntry[] = reviews.map((review, idx) => ({
    sourceLabel: deriveReviewSourceLabel(review, idx),
    ok: true,
    raw: review,
  }))
  return evaluateFreezeGatesFromEntries(state, content, entries, currentBasisHashes)
}

/**
 * Strictly read-only, lock-free draft gate pre-check sharing the exact same
 * `evaluateFreezeGatesFromEntries` single source of truth as `freezeDraft`.
 *
 * Never acquires `.draft` locks, never mutates `state.json`, never ingests manual edits,
 * and never writes to `.memory/ve/prompts/`.
 *
 * @param repoRoot - Absolute repository root path.
 * @param draftId - Target draft identifier.
 * @param options - Optional pre-measured basis hashes and environment dictionary.
 * @returns Structured gate check result with draft metadata and failure details.
 */
export async function checkDraftGates(
  repoRoot: string,
  draftId: string,
  options?: DraftGateCheckOptions,
): Promise<DraftGateCheckResult> {
  if (!isSafeDraftId(draftId)) {
    return {
      ok: false,
      draft_id: draftId,
      failures: [`Invalid draft_id: ${draftId}`],
    }
  }

  const draftDir = getDraftDir(repoRoot, draftId)
  const statePath = join(draftDir, 'state.json')
  if (!existsSync(statePath)) {
    return {
      ok: false,
      draft_id: draftId,
      failures: [`Draft not found: ${draftId}`],
    }
  }

  const loaded = await readDraftStateUnlocked(draftDir)
  if (!loaded.ok) {
    return {
      ok: false,
      draft_id: draftId,
      failures: [`Invalid draft state: ${loaded.errors.join('; ')}`],
    }
  }

  const state = loaded.value
  const baseMeta = {
    draft_id: state.draft_id,
    status: state.status,
    revision: state.revision,
    current_version_file: state.current_version_file,
    current_version_sha256: state.current_version_sha256,
  }

  if (!MUTABLE_DRAFT_STATUSES.has(state.status)) {
    return {
      ok: false,
      ...baseMeta,
      failures: [`Draft ${draftId} is already in terminal status ${state.status}.`],
    }
  }

  const currentPath = join(draftDir, state.current_version_file)
  if (!existsSync(currentPath)) {
    return {
      ok: false,
      ...baseMeta,
      failures: [`Gate 6 failed: draft version file missing on disk (${state.current_version_file}).`],
    }
  }

  const content = await readFile(currentPath, 'utf8')
  const reviewEntries = await loadDraftReviewEntries(draftDir)
  const measuredBasis = options?.currentBasisHashes ?? await computeBasisHashes(repoRoot, options?.env)
  const gate = evaluateFreezeGatesFromEntries(state, content, reviewEntries, measuredBasis)

  return {
    ok: gate.ok,
    ...baseMeta,
    failures: gate.failures,
  }
}

/**
 * Freeze a draft after enforcing all 7 freeze gates and export the final prompt to
 * `<repoRoot>/.memory/ve/prompts/<draft_id>.md` with a non-self-referential `FROZEN_PROOF` block.
 *
 * @param repoRoot - Absolute repository root path.
 * @param draftId - Draft identifier.
 * @param options - Optional measured freeze-time basis hashes, env, and timestamp.
 * @returns Freeze result with exported path or list of gate failures.
 */
export async function freezeDraft(
  repoRoot: string,
  draftId: string,
  options?: {
    readonly currentBasisHashes?: Readonly<Record<string, string>>
    readonly env?: NodeJS.ProcessEnv | undefined
    readonly now?: Date
  },
): Promise<DraftFreezeResult> {
  const draftDir = getDraftDir(repoRoot, draftId)
  if (!existsSync(join(draftDir, 'state.json'))) {
    return { ok: false, failures: [`Draft not found: ${draftId}`] }
  }

  return withDraftLock(draftDir, async () => {
    const loaded = await readDraftStateUnlocked(draftDir)
    if (!loaded.ok) {
      return { ok: false, failures: [`Invalid draft state: ${loaded.errors.join('; ')}`] }
    }
    const state = loaded.value
    if (!MUTABLE_DRAFT_STATUSES.has(state.status)) {
      return { ok: false, failures: [`Draft ${draftId} is already in terminal status ${state.status}.`] }
    }

    const currentPath = join(draftDir, state.current_version_file)
    if (!existsSync(currentPath)) {
      return {
        ok: false,
        failures: [`Gate 6 failed: draft version file missing on disk (${state.current_version_file}).`],
      }
    }

    const content = await readFile(currentPath, 'utf8')
    const reviewEntries = await loadDraftReviewEntries(draftDir)
    const measuredBasis = options?.currentBasisHashes ?? await computeBasisHashes(repoRoot, options?.env)
    const gate = evaluateFreezeGatesFromEntries(state, content, reviewEntries, measuredBasis)
    if (!gate.ok) {
      return { ok: false, failures: gate.failures }
    }

    const exportRel = veFrozenPromptRel(state.draft_id)
    const iso = (options?.now ?? new Date()).toISOString()
    const rawCanonical = stripDraftHeaderLines(content)
    const { executableBody: splitBody, designSummary } = splitFrozenBodyAndSummary(rawCanonical)
    const executableBody = unwrapDraftContractFence(splitBody)
    const finalPromptSha256 = sha256Hex(executableBody)
    const proofBlock = formatFrozenProof({
      draftId: state.draft_id,
      taskSlug: state.task_slug,
      finalPromptPath: exportRel,
      finalPromptSha256,
      frozenAt: iso,
    })
    const exportedContent = formatFrozenExport(proofBlock, executableBody, designSummary)
    const frozenExportSha256 = sha256Hex(exportedContent)
    await writeFileAtomic(join(repoRoot, exportRel), exportedContent, { mode: 0o600 })

    const frozenState: DraftState = {
      ...state,
      status: 'FROZEN',
      frozen_export_path: exportRel,
      final_prompt_sha256: finalPromptSha256,
      frozen_export_sha256: frozenExportSha256,
      frozen_at: iso,
      updated_at: iso,
    }
    await writeDraftState(draftDir, frozenState)
    return { ok: true, state: frozenState, exportPath: exportRel }
  })
}

const FROZEN_PROOF_DRAFT_ID_PATTERN = /^>[ \t]*-[ \t]*`draft_id`:[ \t]*`([^`\r\n]+)`[ \t]*$/mu
const FROZEN_PROOF_FINAL_SHA_PATTERN = /^>[ \t]*-[ \t]*`final_prompt_sha256`:[ \t]*`([a-f0-9]{64})`[ \t]*$/mu

type SafeRepoFileInspection =
  | { readonly ok: true; readonly absPath: string }
  | { readonly ok: false; readonly reason: string }

/**
 * Walk a repository-relative path segment-by-segment using non-following `lstat`,
 * rejecting missing paths, symlinks, non-directory parent segments, and non-regular leaf files.
 */
async function inspectSafeRepoFile(
  resolvedRepoRoot: string,
  segments: readonly string[],
  displayPath: string,
): Promise<SafeRepoFileInspection> {
  let current = resolvedRepoRoot
  for (const [i, seg] of segments.entries()) {
    current = join(current, seg)
    const partial = segments.slice(0, i + 1).join('/')
    let stats: Awaited<ReturnType<typeof lstat>>
    try {
      stats = await lstat(current)
    } catch {
      return { ok: false, reason: `Missing required file or directory: ${displayPath}` }
    }
    if (stats.isSymbolicLink()) {
      return { ok: false, reason: `Symlink path is forbidden: ${partial}` }
    }
    const isLeaf = i === segments.length - 1
    if (isLeaf) {
      if (!stats.isFile()) {
        return { ok: false, reason: `Expected regular file at ${displayPath}` }
      }
    } else if (!stats.isDirectory()) {
      return { ok: false, reason: `Expected directory at ${partial}` }
    }
  }

  return { ok: true, absPath: current }
}

/**
 * Parse a repository-relative POSIX path into safe path segments (allowing
 * repo-local hidden directories such as `.memory/ve/prompts/...`) while rejecting
 * NUL bytes, absolute paths, empty segments, `.` / `..` traversal, and backslashes.
 */
function parseSafeRepoRelativeSegments(rawPath: string): {
  readonly ok: true
  readonly normalizedPath: string
  readonly segments: readonly string[]
} | {
  readonly ok: false
  readonly reason: string
} {
  if (rawPath.includes('\0')) {
    return { ok: false, reason: 'NUL byte is forbidden.' }
  }
  if (rawPath.includes('\\')) {
    return { ok: false, reason: 'Backslash separators are forbidden.' }
  }
  if (isAbsolute(rawPath) || rawPath.startsWith('/') || /^[a-zA-Z]:/u.test(rawPath)) {
    return { ok: false, reason: 'Absolute paths are forbidden.' }
  }
  const segments = rawPath.split('/')
  if (segments.length === 0 || segments.some(seg => seg.length === 0 || seg === '.' || seg === '..')) {
    return { ok: false, reason: 'Path must contain only non-empty, non-traversal segments.' }
  }
  return { ok: true, normalizedPath: segments.join('/'), segments }
}

/**
 * Strictly read-only, Fail-Closed loader validating a `FROZEN` draft and its
 * exported prompt (including non-following `lstat` checks, `frozen_export_sha256`,
 * `final_prompt_sha256`, `FROZEN_PROOF` metadata, and `stripFrozenProof` body hash)
 * before `/ve run impl <draft_id>` launches Implementation Team Lead.
 *
 * @param repoRoot - Absolute or relative repository root path.
 * @param draftId - Target foreman draft identifier.
 * @returns Validated frozen state, raw export, and canonical body, or a Fail-Closed error.
 */
export async function loadFrozenDraftForRun(
  repoRoot: string,
  draftId: string,
): Promise<FrozenDraftForRunResult> {
  if (!isSafeDraftId(draftId)) {
    return { ok: false, error: `Invalid draft_id: ${draftId}` }
  }

  const resolvedRepoRoot = resolve(repoRoot)
  const stateRelPath = veDraftStateRel(draftId)
  const stateCheck = await inspectSafeRepoFile(
    resolvedRepoRoot,
    [...VE_DRAFTS_DIR_SEGMENTS, draftId, 'state.json'],
    stateRelPath,
  )
  if (!stateCheck.ok) {
    return { ok: false, error: `Cannot load draft ${draftId}: ${stateCheck.reason}` }
  }

  const rawState = await readFile(stateCheck.absPath, 'utf8')
  const parsedState = parseJsonSafe(rawState, stateRelPath)
  if (!parsedState.ok) {
    return { ok: false, error: `Invalid draft state JSON: ${parsedState.errors.join('; ')}` }
  }
  const validatedState = validateDraftState(parsedState.value, stateRelPath)
  if (!validatedState.ok) {
    return { ok: false, error: `Invalid draft state: ${validatedState.errors.join('; ')}` }
  }
  const state = validatedState.value
  if (state.draft_id !== draftId) {
    return {
      ok: false,
      error: `Draft state draft_id mismatch: expected "${draftId}", got "${state.draft_id}".`,
    }
  }

  if (state.status !== 'FROZEN') {
    return {
      ok: false,
      error: `Draft ${draftId} is in status ${state.status}; /ve run impl requires a FROZEN draft.`,
    }
  }

  if (typeof state.frozen_export_path !== 'string' || state.frozen_export_path.trim().length === 0) {
    return {
      ok: false,
      error: `Frozen draft ${draftId} is missing frozen_export_path in state.json.`,
    }
  }

  const relCheck = parseSafeRepoRelativeSegments(state.frozen_export_path)
  if (!relCheck.ok) {
    return {
      ok: false,
      error: `Invalid frozen_export_path "${state.frozen_export_path}": ${relCheck.reason}`,
    }
  }

  if (typeof state.frozen_export_sha256 !== 'string' || !SHA256_PATTERN.test(state.frozen_export_sha256)) {
    return {
      ok: false,
      error: `Frozen draft ${draftId} is missing a valid 64-hex frozen_export_sha256 in state.json.`,
    }
  }
  if (typeof state.final_prompt_sha256 !== 'string' || !SHA256_PATTERN.test(state.final_prompt_sha256)) {
    return {
      ok: false,
      error: `Frozen draft ${draftId} is missing a valid 64-hex final_prompt_sha256 in state.json.`,
    }
  }

  const exportCheck = await inspectSafeRepoFile(
    resolvedRepoRoot,
    relCheck.segments,
    relCheck.normalizedPath,
  )
  if (!exportCheck.ok) {
    return { ok: false, error: `Cannot load frozen export for ${draftId}: ${exportCheck.reason}` }
  }

  const rawExport = await readFile(exportCheck.absPath, 'utf8')
  const actualExportSha = sha256Hex(rawExport)
  if (actualExportSha !== state.frozen_export_sha256) {
    return {
      ok: false,
      error: `Frozen export hash mismatch for ${draftId}: expected ${state.frozen_export_sha256}, got ${actualExportSha}.`,
    }
  }

  const parsed = parseFrozenExport(rawExport)
  if (!parsed.ok) {
    if (parsed.code === 'missing_proof' || parsed.code === 'malformed_proof') {
      return {
        ok: false,
        error: `Frozen export ${relCheck.normalizedPath} is missing a valid VE_FROZEN_PROOF block (${parsed.reason}).`,
      }
    }
    return {
      ok: false,
      error: `Frozen export ${relCheck.normalizedPath} failed stripFrozenProof canonical body hash verification (${parsed.reason}).`,
    }
  }

  const proofDraftId = FROZEN_PROOF_DRAFT_ID_PATTERN.exec(parsed.proofBody)?.[1]
  const proofFinalSha = FROZEN_PROOF_FINAL_SHA_PATTERN.exec(parsed.proofBody)?.[1]
  if (proofDraftId !== state.draft_id) {
    return {
      ok: false,
      error: `FROZEN_PROOF draft_id mismatch: expected "${state.draft_id}", got "${proofDraftId ?? 'missing'}".`,
    }
  }
  if (proofFinalSha !== state.final_prompt_sha256) {
    return {
      ok: false,
      error: `FROZEN_PROOF final_prompt_sha256 mismatch: expected ${state.final_prompt_sha256}, got ${proofFinalSha ?? 'missing'}.`,
    }
  }

  if (sha256Hex(parsed.canonicalBody) !== state.final_prompt_sha256) {
    return {
      ok: false,
      error: `Frozen export ${relCheck.normalizedPath} failed stripFrozenProof canonical body hash verification.`,
    }
  }

  return {
    ok: true,
    state,
    exportRelPath: relCheck.normalizedPath,
    rawExport,
    canonicalBody: parsed.canonicalBody,
    executablePrompt: parsed.executablePrompt,
  }
}

/**
 * Close a mutable foreman draft (`DRAFTING`, `WAITING_USER`, `EXTERNAL_REVIEW`,
 * or `READY_TO_FREEZE`) by atomically transitioning its `state.json` status to
 * terminal `CLOSED` while preserving all historical draft files on disk.
 *
 * Performs a complete lock-free read-only pre-check before acquiring the per-draft
 * lock so every rejected call (invalid ID, missing draft, symlink, corrupt state,
 * ID mismatch, or already-terminal status) performs zero disk writes and never
 * creates directories or `.draft.lock`, then repeats all checks inside the lock
 * to guard against TOCTOU races.
 *
 * @param repoRoot - Absolute or relative repository root path.
 * @param draftId - Target foreman draft identifier.
 * @param options - Optional clock override for deterministic tests.
 * @returns Closed draft metadata or a Fail-Closed error.
 */
export async function closeDraft(
  repoRoot: string,
  draftId: string,
  options?: { readonly now?: Date },
): Promise<CloseDraftResult> {
  if (!isSafeDraftId(draftId)) {
    return { ok: false, error: `Invalid draft_id: ${draftId}.` }
  }

  const resolvedRepoRoot = resolve(repoRoot)
  const draftDir = getDraftDir(resolvedRepoRoot, draftId)
  const stateSegments = [...VE_DRAFTS_DIR_SEGMENTS, draftId, 'state.json'] as const
  const stateDisplayPath = veDraftStateRel(draftId)

  const precheck = await inspectSafeRepoFile(resolvedRepoRoot, stateSegments, stateDisplayPath)
  if (!precheck.ok) {
    return { ok: false, error: precheck.reason }
  }
  const preLoaded = await readDraftStateUnlocked(draftDir)
  if (!preLoaded.ok) {
    return { ok: false, error: `Invalid draft state for ${draftId}: ${preLoaded.errors.join('; ')}` }
  }
  if (preLoaded.value.draft_id !== draftId) {
    return {
      ok: false,
      error: `Draft state draft_id mismatch: expected "${draftId}", got "${preLoaded.value.draft_id}".`,
    }
  }
  if (!MUTABLE_DRAFT_STATUSES.has(preLoaded.value.status)) {
    return {
      ok: false,
      error: `Draft ${draftId} is already in terminal status ${preLoaded.value.status} and cannot be closed.`,
    }
  }

  return withDraftLock(draftDir, async () => {
    const lockCheck = await inspectSafeRepoFile(resolvedRepoRoot, stateSegments, stateDisplayPath)
    if (!lockCheck.ok) {
      return { ok: false, error: lockCheck.reason }
    }
    const loaded = await readDraftStateUnlocked(draftDir)
    if (!loaded.ok) {
      return { ok: false, error: `Invalid draft state for ${draftId}: ${loaded.errors.join('; ')}` }
    }
    const state = loaded.value
    if (state.draft_id !== draftId) {
      return {
        ok: false,
        error: `Draft state draft_id mismatch: expected "${draftId}", got "${state.draft_id}".`,
      }
    }
    if (!MUTABLE_DRAFT_STATUSES.has(state.status)) {
      return {
        ok: false,
        error: `Draft ${draftId} is already in terminal status ${state.status} and cannot be closed.`,
      }
    }

    const updatedState: DraftState = {
      ...state,
      status: 'CLOSED',
      updated_at: (options?.now ?? new Date()).toISOString(),
    }
    await writeDraftState(draftDir, updatedState)
    return {
      ok: true,
      draftId,
      previousStatus: state.status,
      state: updatedState,
    }
  })
}
