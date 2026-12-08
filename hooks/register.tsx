import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type { DiffView, FileEntry, LineSelection, RepoStatus, Selected, Side } from '../types'
import {
  diffArgv,
  emptyStatus,
  gapsAround,
  hunkPromptText,
  hunkRange,
  isProbablyBinary,
  parseHunk,
  parseLineCounts,
  parseNumstat,
  parseStatus,
  splitHunks,
} from './git'
import type { DiffLine, Gap } from './git'
import { highlightLine, newHighlightState } from './highlight'
import type { Token, TokenKind } from './highlight'
import { ACTION_GLYPH, ACTION_SVG, fileTypeIcon } from './icons'
import type { ActionIcon } from './icons'

const PANE = 'gitenko'
const TITLE = 'Gitenko'
const POLL_MS = 5_000
/** Rows a section draws per page. */
const SECTION_PAGE_ROWS = 25
/** Diff lines drawn at first and added per "Show more". */
const DIFF_PAGE_LINES = 200
/** When to bring the next file to the top after staging: once the pane has redrawn, then once more after the diff text lands. */
const REVEAL_DELAYS_MS = [60, 350]
/** Files read for "unmodified lines" stop at this size. */
const MAX_FILE_CHARS = 1_500_000

const status = atom({ plugin: 'gitenko', key: 'status' } as const, emptyStatus())
const selected = atom({ plugin: 'gitenko', key: 'selected' } as const, null as Selected)
const diff = atom({ plugin: 'gitenko', key: 'diff' } as const, null as DiffView)
const pendingRestore = atom({ plugin: 'gitenko', key: 'pendingRestore' } as const, null as Selected)
const busy = atom({ plugin: 'gitenko', key: 'busy' } as const, '')
const diffLimit = atom({ plugin: 'gitenko', key: 'diffLimit' } as const, DIFF_PAGE_LINES)
const expanded = atom({ plugin: 'gitenko', key: 'expanded' } as const, [] as string[])
const collapsed = atom({ plugin: 'gitenko', key: 'collapsed' } as const, [] as string[])
const sectionRowsAtom = atom({ plugin: 'gitenko', key: 'sectionRows' } as const, {} as Record<string, number>)
const commitMessage = atom({ plugin: 'gitenko', key: 'commitMessage' } as const, '')
/** Bumped after a commit, so the message field is drawn afresh, empty. */
const commitRound = atom({ plugin: 'gitenko', key: 'commitRound' } as const, 0)
/** The last commit made from the pane, shown under the message box until the next message is typed. */
const lastCommit = atom({ plugin: 'gitenko', key: 'lastCommit' } as const, null as { sha: string; subject: string } | null)
/** How the last push from the pane went, shown under the message box. */
const pushResult = atom({ plugin: 'gitenko', key: 'pushResult' } as const, null as { ok: boolean; text: string } | null)
const lineSelection = atom({ plugin: 'gitenko', key: 'lineSelection' } as const, null as LineSelection)

type Engine = EngineInterface

/** The open diff's text: kept here, since state values are size-bound. */
let diffBody: { key: string; hunks: string[]; fileLines: string[] | null } | null = null
let diffVersion = 0
let repoRootCache: string | null = null
let lastRaw = ''
let refreshing: Promise<void> | null = null

async function git($: Engine, argv: string[], cwd?: string) {
  return $.process.run(argv, cwd ? { cwd } : undefined)
}

async function repoRoot($: Engine): Promise<string | null> {
  if (repoRootCache) return repoRootCache
  const result = await git($, ['git', 'rev-parse', '--show-toplevel'])
  if (result.exitCode !== 0) return null
  repoRootCache = result.stdout.trim()
  return repoRootCache
}

/** Re-reads `git status` and line counts. Concurrent calls share one run; unchanged output writes nothing. */
function refresh($: Engine, options: { force?: boolean } = {}): Promise<void> {
  if (refreshing) return refreshing
  refreshing = readStatus($, options.force === true).finally(clearRefreshing)
  return refreshing
}

function clearRefreshing(): void {
  refreshing = null
}

async function readStatus($: Engine, force: boolean): Promise<void> {
  try {
    const root = await repoRoot($)
    if (!root) {
      if (lastRaw !== '<no-repo>') {
        lastRaw = '<no-repo>'
        await update($, status, () => notARepo())
      }
      return
    }
    const quiet = ['git', '-c', 'core.quotepath=off']
    const [statusRun, unstagedRun, stagedRun, unpushedRun] = await Promise.all([
      git($, [...quiet, 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], root),
      git($, [...quiet, 'diff', '--numstat', '-z', '-M'], root),
      git($, [...quiet, 'diff', '--cached', '--numstat', '-z', '-M'], root),
      // What a push would send: commits on HEAD that no remote has yet.
      git($, ['git', 'rev-list', '--count', 'HEAD', '--not', '--remotes'], root),
    ])
    if (statusRun.exitCode !== 0) {
      await showError($, statusRun.stderr.trim() || 'git status failed.')
      return
    }
    const next = parseStatus(statusRun.stdout, root)
    const textUntracked = next.untracked.map(file => file.path).filter(path => !isProbablyBinary(path)).slice(0, 500)
    const countRun = textUntracked.length > 0 ? await git($, ['wc', '-l', '--', ...textUntracked], root) : null
    const raw = [statusRun.stdout, unstagedRun.stdout, stagedRun.stdout, unpushedRun.stdout, countRun?.stdout ?? ''].join('\u0001')
    if (!force && raw === lastRaw) return
    lastRaw = raw

    next.unpushed = unpushedRun.exitCode === 0 ? Number(unpushedRun.stdout.trim()) || 0 : 0
    const unstagedCounts = parseNumstat(unstagedRun.stdout)
    const stagedCounts = parseNumstat(stagedRun.stdout)
    const lineCounts = countRun ? parseLineCounts(countRun.stdout) : {}
    next.unstaged = next.unstaged.map(file => withCounts(file, unstagedCounts[file.path]))
    next.staged = next.staged.map(file => withCounts(file, stagedCounts[file.path]))
    next.untracked = next.untracked.map(file => {
      const lines = lineCounts[file.path]
      return lines === undefined ? file : { ...file, added: lines, deleted: 0 }
    })
    await update($, status, () => next)
    await reconcileSelection($, next)
  } catch (error) {
    await showError($, error instanceof Error ? error.message : String(error))
  }
}

function withCounts(file: FileEntry, counts?: { added: number; deleted: number }): FileEntry {
  return counts ? { ...file, added: counts.added, deleted: counts.deleted } : file
}

function notARepo(): RepoStatus {
  return { ...emptyStatus(), error: 'Not a Git repository.' }
}

async function showError($: Engine, message: string): Promise<void> {
  await update($, status, current => ({ ...current, error: message }))
}

function findEntry(repo: RepoStatus, pick: Selected): FileEntry | undefined {
  if (!pick) return undefined
  return repo[pick.side].find(file => file.path === pick.path)
}

/** Keeps the open diff in step: reload it, follow the file to its other side, or close it. */
async function reconcileSelection($: Engine, repo: RepoStatus): Promise<void> {
  const pick = await read($, selected)
  if (!pick) return
  if (findEntry(repo, pick)) {
    await loadDiff($, pick)
    return
  }
  const sides: Side[] = ['unstaged', 'staged', 'untracked', 'conflicted']
  const moved = sides.find(side => repo[side].some(file => file.path === pick.path))
  if (moved) {
    const next = { path: pick.path, side: moved }
    await update($, selected, () => next)
    await loadDiff($, next)
    return
  }
  await update($, selected, () => null)
  await update($, diff, () => null)
}

async function loadDiff($: Engine, pick: { path: string; side: Side }): Promise<void> {
  const repo = await read($, status)
  const file = findEntry(repo, pick)
  const result = await git($, diffArgv(pick.path, pick.side, file?.origPath), repo.root)
  // `--no-index` exits 1 when the files differ, which is the point.
  const failed = result.exitCode !== 0 && !(pick.side === 'untracked' && result.exitCode === 1)
  const base = { ...pick, isBinary: false, isTruncated: false, error: '', isLoading: false }
  if (failed) {
    diffBody = { key: `${pick.side}:${pick.path}`, hunks: [], fileLines: null }
    diffVersion += 1
    await update($, diff, () => ({ ...base, error: result.stderr.trim() || 'git diff failed.', version: diffVersion }))
    return
  }
  const split = splitHunks(result.stdout)
  let fileLines: string[] | null = null
  // The new side of the file, for expanding the unmodified lines between changes.
  if (!split.isBinary && pick.side !== 'untracked' && file?.code !== 'D') {
    const content =
      pick.side === 'staged'
        ? await git($, ['git', 'show', `:${pick.path}`], repo.root)
        : await git($, ['cat', '--', pick.path], repo.root)
    if (content.exitCode === 0 && content.stdout.length <= MAX_FILE_CHARS) {
      fileLines = content.stdout.split('\n')
      if (fileLines[fileLines.length - 1] === '') fileLines.pop()
    }
  }
  diffBody = { key: `${pick.side}:${pick.path}`, hunks: split.hunks, fileLines }
  diffVersion += 1
  await update($, diff, () => ({ ...base, isBinary: split.isBinary, isTruncated: split.isTruncated, version: diffVersion }))
}

/** Runs one git change, then re-reads. Any failure is shown as a toast. */
async function act($: Engine, label: string, argv: string[]): Promise<void> {
  const repo = await read($, status)
  await update($, busy, () => label)
  try {
    const result = await git($, argv, repo.root)
    if (result.exitCode !== 0) {
      $.ui.toast(`${label} failed: ${result.stderr.trim().split('\n')[0] ?? 'git error'}`)
    }
  } finally {
    await update($, busy, () => '')
    await update($, pendingRestore, () => null)
    await refresh($, { force: true })
  }
}

function withOrig(file: FileEntry): string[] {
  return file.origPath ? [file.origPath, file.path] : [file.path]
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0] ?? ''
}

/** Commits what is staged with the message typed in the pane. */
async function commitStaged($: Engine, message: string): Promise<void> {
  const repo = await read($, status)
  const text = message.trim()
  if (text.length === 0) {
    $.ui.toast('Write a commit message first.')
    return
  }
  if (repo.staged.length === 0) {
    $.ui.toast('Nothing is staged. Stage files first.')
    return
  }
  await update($, busy, () => 'Committing')
  try {
    const result = await git($, ['git', 'commit', '-m', text], repo.root)
    if (result.exitCode !== 0) {
      $.ui.toast(`Commit failed: ${firstLine(result.stderr || result.stdout) || 'git error'}`)
      return
    }
    await update($, commitMessage, () => '')
    await update($, commitRound, round => round + 1)
    // `[branch abc1234] Subject` is git's summary line.
    const summary = /^\[[^\]]*?\s([0-9a-f]{7,40})\]\s(.*)$/.exec(firstLine(result.stdout))
    await update($, lastCommit, () => ({ sha: summary?.[1] ?? '', subject: summary?.[2] ?? firstLine(text) }))
    await update($, pushResult, () => null)
    $.ui.toast(firstLine(result.stdout) || 'Committed.')
  } finally {
    await update($, busy, () => '')
    await refresh($, { force: true })
  }
}

/**
 * Pushes the branch; a branch with no upstream is published to origin. Never
 * waits on a password prompt: without stored credentials it fails at once.
 */
async function pushBranch($: Engine): Promise<void> {
  const repo = await read($, status)
  if (repo.unpushed === 0) {
    await update($, pushResult, () => ({ ok: false, text: 'Nothing to push: commit first.' }))
    return
  }
  const target = repo.upstream || `origin/${repo.branch}`
  const count = repo.unpushed
  const argv = repo.upstream ? ['git', 'push'] : ['git', 'push', '-u', 'origin', 'HEAD']
  await update($, busy, () => 'Pushing')
  try {
    const result = await $.process.run(argv, {
      cwd: repo.root,
      timeoutMs: 120_000,
      env: { GIT_TERMINAL_PROMPT: '0' },
    })
    if (result.exitCode !== 0) {
      const reason = result.stderr.split('\n').find(line => /error|fatal|rejected|denied/i.test(line)) ?? firstLine(result.stderr)
      const text = `Push failed: ${reason.trim() || 'git error'}`
      await update($, pushResult, () => ({ ok: false, text }))
      $.ui.toast(text)
      return
    }
    const text = `Pushed ${count} ${count === 1 ? 'commit' : 'commits'} to ${target}${repo.upstream ? '' : ' (new branch on origin)'}`
    await update($, lastCommit, () => null)
    await update($, pushResult, () => ({ ok: true, text }))
    $.ui.toast(text)
  } catch (error) {
    const text = `Push failed: ${error instanceof Error ? error.message : String(error)}`
    await update($, pushResult, () => ({ ok: false, text }))
    $.ui.toast(text)
  } finally {
    await update($, busy, () => '')
    await refresh($, { force: true })
  }
}

/**
 * Staging or unstaging a file ends its review: its open diff closes.
 * Says whether it was the open one.
 */
async function closeIfOpen($: Engine, file: FileEntry): Promise<boolean> {
  const current = await read($, selected)
  if (current?.path !== file.path) return false
  await update($, selected, () => null)
  await update($, diff, () => null)
  await update($, lineSelection, () => null)
  return true
}

/**
 * Staging the file under review moves the review on: the first file in
 * Changes opens, or, when Changes is empty, the first untracked file.
 */
async function stageFile($: Engine, file: FileEntry) {
  const wasOpen = await closeIfOpen($, file)
  await act($, `Stage ${file.path}`, ['git', 'add', '-A', '--', ...withOrig(file)])
  if (!wasOpen) return
  const repo = await read($, status)
  const side: Side | null = repo.unstaged.length > 0 ? 'unstaged' : repo.untracked.length > 0 ? 'untracked' : null
  const next = side ? repo[side][0] : undefined
  if (!side || !next) return
  // The first file is on a section's first page.
  await update($, sectionRowsAtom, current => ({ ...current, [side]: 0 }))
  await update($, collapsed, current => current.filter(one => one !== side))
  await selectFile($, { path: next.path, side })
  // The next file is first in its section: the section's header goes to the
  // top, so "Changes" or "Untracked" stays in view with the file right under it.
  revealRowAtTop($, `section:${side}`)
}

/**
 * Puts a row (by its button's key) at the top of the pane. Asked again after the redraw:
 * a scroll made at once would be undone when the closed diff above it
 * collapses and everything below shifts up by its height.
 */
function revealRowAtTop($: Engine, key: string): void {
  for (const delayMs of REVEAL_DELAYS_MS) {
    $.clock.after(delayMs, () => {
      void $.ui.scroll({ in: PANE, to: { key }, block: 'start' }).catch(() => undefined)
    })
  }
}

async function unstageFile($: Engine, file: FileEntry) {
  await closeIfOpen($, file)
  return act($, `Unstage ${file.path}`, ['git', 'restore', '--staged', '--', ...withOrig(file)])
}

function restoreFile($: Engine, file: FileEntry, side: Side) {
  if (side === 'untracked') {
    return act($, `Delete ${file.path}`, ['git', 'clean', '-f', '-q', '--', file.path])
  }
  return act($, `Restore ${file.path}`, ['git', 'restore', '--worktree', '--', file.path])
}

async function selectFile($: Engine, pick: { path: string; side: Side }): Promise<void> {
  const current = await read($, selected)
  if (current && current.path === pick.path && current.side === pick.side) {
    await update($, selected, () => null)
    await update($, diff, () => null)
    await update($, lineSelection, () => null)
    return
  }
  await update($, selected, () => pick)
  await update($, diffLimit, () => DIFF_PAGE_LINES)
  await update($, expanded, () => [])
  await update($, lineSelection, () => null)
  // Open the row at once; the diff fills in when git answers.
  diffVersion += 1
  await update($, diff, () => ({
    ...pick,
    isBinary: false,
    isTruncated: false,
    error: '',
    isLoading: true,
    version: diffVersion,
  }))
  await loadDiff($, pick)
}

/** A press on a line number: picks that line, or stretches the pick to it. */
async function pickLine($: Engine, key: string, ordinal: number): Promise<void> {
  const current = await read($, lineSelection)
  if (current && current.key === key && current.from === current.to && current.from !== ordinal) {
    await update($, lineSelection, () => ({
      key,
      from: Math.min(current.from, ordinal),
      to: Math.max(current.from, ordinal),
    }))
    return
  }
  if (current && current.key === key && current.from === ordinal && current.to === ordinal) {
    await update($, lineSelection, () => null)
    return
  }
  await update($, lineSelection, () => ({ key, from: ordinal, to: ordinal }))
}


/** Cursor-like colours: orange keywords and calls, lavender strings, blue names. */
const TOKEN_COLOR: Record<TokenKind, string | undefined> = {
  plain: undefined,
  punctuation: undefined,
  control: '#EFA36D',
  storage: '#EFA36D',
  literal: '#8FB7F7',
  string: '#BCA6F7',
  number: '#BCA6F7',
  comment: '#6E7681',
  function: '#EFA36D',
  type: '#8FB7F7',
  variable: '#8FB7F7',
  property: '#8FB7F7',
  constant: '#8FB7F7',
  tag: '#EFA36D',
  component: '#8FB7F7',
  attribute: '#8FB7F7',
  regexp: '#BCA6F7',
  selector: '#EFA36D',
}
const ITALIC_KINDS = new Set<TokenKind>(['storage', 'comment'])

const LINE_BACKGROUND = { add: '#3fb9501c', del: '#f851491c' } as const
const LINE_ACCENT = { add: '#3FB950', del: '#F85149' } as const
const LINE_NUMBER = { add: '#56B77A', del: '#E5736B' } as const
const PICKED_BACKGROUND = '#388bfd33'
const ADDED_COLOR = '#56B77A'
const DELETED_COLOR = '#E5736B'
const SELECTED_TINT = '#ffffff0f'
const ROW_HOVER = '#ffffff08'
const GAP_TINT = '#ffffff08'
const SEPARATOR = '#ffffff0d'
/** Stands in for the hovered row's colour behind the chevron that covers a file icon. */
const HOVER_PATCH = '#ffffff17'
const INVISIBLE = '#00000000'
/** An opaque tooltip fill: it sits over the row's own content. */
const TOOLTIP_BACKGROUND = '#2c2c2e'
const CHEVRON_COLOR = '#A0A4AB'
/** Cells for the chevron and the file icon at the start of a row; a mono character is one cell. */
const CHEVRON_CELLS = 2
const ICON_CELLS = 3
/** A 1px separator, stretched to the row's width. */
const HAIRLINE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1" preserveAspectRatio="none"><path d="M0 0h1v1H0z" fill="#ffffff14"/></svg>'

const STATUS_LABEL: Record<string, { text: string; color: string }> = {
  A: { text: 'New', color: ADDED_COLOR },
  '?': { text: 'New', color: ADDED_COLOR },
  D: { text: 'Deleted', color: DELETED_COLOR },
  R: { text: 'Renamed', color: '#8FB7F7' },
  C: { text: 'Copied', color: '#8FB7F7' },
  U: { text: 'Conflict', color: DELETED_COLOR },
}

const SECTION_TITLE: Record<Side, string> = {
  conflicted: 'Merge conflicts',
  staged: 'Staged',
  unstaged: 'Changes',
  untracked: 'Untracked',
}


/** Leading spaces and tabs as no-break spaces, so indentation survives drawing. */
function keepIndent(text: string): string {
  const indent = /^[ \t]*/.exec(text)?.[0] ?? ''
  return indent.replace(/\t/g, '  ').replace(/ /g, ' ') + text.slice(indent.length)
}

function pad(value: number | null, width: number): string {
  const text = value == null ? '' : String(value)
  return ' '.repeat(Math.max(0, width - text.length)) + text
}

/** A short id for hover scopes, which are capped at 64 characters. */
function shortId(text: string): string {
  let hash = 0
  for (let index = 0; index < text.length; index += 1) hash = (hash * 31 + text.charCodeAt(index)) | 0
  return (hash >>> 0).toString(36)
}

function diffMarker(kind: DiffLine['kind']): string {
  return kind === 'add' ? '+' : kind === 'del' ? '-' : ' '
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({ name: 'git', description: 'Open the Git pane: stage, unstage and restore files' })
    void $.ui.open({ id: PANE, title: TITLE })
    lastRaw = ''
    repoRootCache = null
    await refresh($, { force: true })
    $.clock.every(POLL_MS, () => {
      void refresh($)
    })
    return started
  })

  on('command.run', { command: 'git' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })
    await refresh($, { force: true })
    return { text: 'Git pane opened.' }
  })

  // Claude's own edits and commands show up as soon as the call ends.
  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    void refresh($)
    return result
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Link, Markdown, Input } = $.ui.resolve(e)
    const resolved = $.ui.resolve(e)
    const Svg = 'Svg' in resolved ? resolved.Svg : undefined
    const repo = await read($, status)
    const pick = await read($, selected)
    const view = await read($, diff)
    const pending = await read($, pendingRestore)
    const working = await read($, busy)
    const limit = await read($, diffLimit)
    const openGaps = await read($, expanded)
    const closedSections = await read($, collapsed)
    const sectionRows = await read($, sectionRowsAtom)
    const picked = await read($, lineSelection)
    const committed = await read($, lastCommit)
    const pushed = await read($, pushResult)
    const message = await read($, commitMessage)
    const round = await read($, commitRound)

    /**
     * An SVG that takes presses: the image draws, a clear button laid over it
     * takes the click. `cover` is drawn over the image while `coverScope` is hovered.
     */
    function svgButton(options: {
      key: string
      svg: string
      label: string
      onPress: () => void
      scope?: string
      cover?: { svg: string; scope: string }
    }) {
      if (!Svg) return null
      return (
        <Box
          key={`wrap:${options.key}`}
          position="relative"
          width={3}
          height={1}
          alignItems="center"
          justifyContent="center"
          {...(options.scope ? { hover: { scope: options.scope } } : {})}
        >
          <Svg source={options.svg} alt={options.label} width={16} height={16} />
          {options.cover ? (
            <Box
              position="absolute"
              top={0}
              left={0}
              width={3}
              height={1}
              display="none"
              hover={{ scope: options.cover.scope, display: 'flex' }}
              backgroundColor="inverseText"
            >
              <Box width={3} height={1} backgroundColor={HOVER_PATCH} alignItems="center" justifyContent="center">
                <Svg source={options.cover.svg} alt="" width={16} height={16} />
              </Box>
            </Box>
          ) : null}
          <Box position="absolute" top={0} left={0} width={3} height={1} alignItems="stretch">
            {/* The label is what the app shows as the icon's tooltip. */}
            <Button key={options.key} label={options.label} plain onPress={options.onPress}>
              <Text color={INVISIBLE}>{'   '}</Text>
            </Button>
          </Box>
        </Box>
      )
    }

    /**
     * A tooltip, revealed while the keyed Box around it is hovered.
     *
     * Its hover names no `scope` on purpose: that is the form the app can lift
     * into a floating card. Where it can't, it is drawn inline, so it sits just
     * above the icon: rows drawn earlier lie under it, while anything hanging
     * below a row would be covered by the rows after it. The border is the fill
     * colour, there only for the rounded corners; the padding is set here, since
     * a bordered Box otherwise gets the app's larger default. `end` lines it up
     * with the right edge and opens it leftward; `start` opens it rightward,
     * for controls near the pane's left edge.
     */
    function tooltip(tip: string, align: 'end' | 'start' = 'end') {
      return (
        <Box
          position="absolute"
          {...(align === 'end' ? { right: 0 } : { left: 0 })}
          bottom={1}
          display="none"
          hover={{ display: 'flex' }}
          backgroundColor={TOOLTIP_BACKGROUND}
          borderStyle="round"
          borderColor={TOOLTIP_BACKGROUND}
          paddingX="sm"
          paddingY="xs"
        >
          <Text size="footnote" wrap="clip">
            {tip}
          </Text>
        </Box>
      )
    }

    /** An icon button from the one icon set, with a tooltip on hover. */
    function iconButton(key: string, icon: ActionIcon, tip: string, onPress: () => void) {
      const scope = `tip:${shortId(key)}`
      if (!Svg) {
        return (
          <Box key={`wrap:${key}`} position="relative" hover={{ scope }}>
            <Button key={key} label={tip} plain dimColor hover={{ scope, dimColor: false }} onPress={onPress}>
              <Text>{ACTION_GLYPH[icon]}</Text>
            </Button>
          </Box>
        )
      }
      return (
        <Box key={`tipwrap:${key}`} position="relative">
          {svgButton({ key, svg: ACTION_SVG[icon], label: tip, onPress })}
          {tooltip(tip)}
        </Box>
      )
    }

    /**
     * An icon that is a link to a file. It is drawn through Markdown, which the
     * app renders as it renders a chat reply, so the click opens the file the
     * way a file link in the chat does: in Claude Code. (A plain `Link` only
     * takes https: on the desktop.) The link text is no-break spaces laid over
     * the icon, so only the SVG shows.
     */
    function fileLinkIcon(key: string, path: string, tip: string) {
      const href = `file://${encodeURI(`${repo.root}/${path}`)}`
      const scope = `tip:${shortId(key)}`
      if (!Svg) {
        return (
          <Box key={`wrap:${key}`} position="relative" hover={{ scope }}>
            <Link href={href} label={tip}>
              {ACTION_GLYPH.open}
            </Link>
          </Box>
        )
      }
      return (
        <Box key={`tipwrap:${key}`} position="relative">
          <Box key={`wrap:${key}`} position="relative" width={3} height={1} alignItems="center" justifyContent="center">
            <Svg source={ACTION_SVG.open} alt={tip} width={16} height={16} />
            {/* The link covers the whole icon cell, centred on it. */}
            <Box
              position="absolute"
              top={0}
              left={0}
              width={3}
              height={1}
              overflow="hidden"
              alignItems="center"
              justifyContent="center"
            >
              <Markdown key={`md:${key}`} text={`[\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0](${href} "${tip}")`} />
            </Box>
          </Box>
          {tooltip(tip)}
        </Box>
      )
    }

    /**
     * One list row. The main button spans the whole row and lies over the
     * file icon (drawn beneath it), so its own rounded hover is the row's
     * hover and a press anywhere but the actions opens the row. The chevron
     * is text inside the button, shown on hover (always, when open).
     */
    function listRow(options: {
      key: string
      label: string
      onPress: () => void
      icon: { svg: string; glyph: string; color: string } | null
      isOpen: boolean
      content: RenderChildren
      right: RenderChildren
      isSelected?: boolean
    }) {
      const scope = `row:${shortId(options.key)}`
      const chevron = options.isOpen ? '▾' : '▸'
      return (
        <Box key={`listrow:${options.key}`} flexDirection="column">
          <Box
            key={`row:${options.key}`}
            flexDirection="row"
            alignItems="center"
            paddingY="sm"
            hover={{ scope }}
            {...(options.isSelected ? { backgroundColor: SELECTED_TINT } : {})}
          >
            {Svg && options.icon ? (
              <Box width={ICON_CELLS} position='absolute' marginLeft={CHEVRON_CELLS} alignItems="center" justifyContent="center">
                <Svg source={options.icon.svg} alt="" width={16} height={16} />
              </Box>
            ) : null}
            <Box
              position="relative"
              flexGrow={1}
              flexShrink={1}
              overflow="hidden"
            >
              <Button key={options.key} label={options.label} plain onPress={options.onPress}>
                <Text mono color={CHEVRON_COLOR}>
                  {`${chevron}`}
                </Text>
                {Svg && options.icon ? (
                  <Text mono>{' '.repeat(ICON_CELLS)}</Text>
                ) : options.icon ? (
                  <Text color={options.icon.color} mono>
                    {`${options.icon.glyph.padEnd(2, ' ')} `}
                  </Text>
                ) : null}
                <Text>{' '}</Text>
                {options.content}
              </Button>
            </Box>
            <Box flexDirection="row" alignItems="center" gap={1} paddingRight={1}>
              {options.right}
            </Box>
          </Box>
          {Svg ? <Svg source={HAIRLINE_SVG} alt="" height={1} /> : null}
        </Box>
      )
    }

    if (!repo.isRepo) {
      return (
        <Box flexDirection="column" gap={1}>
          <Text dimColor>{repo.error || 'Reading the repository...'}</Text>
          {iconButton('refresh', 'refresh', 'Refresh', () => void refresh($, { force: true }))}
        </Box>
      )
    }


    function fileActions(file: FileEntry, side: Side, id: string, isOpen: boolean) {
      const isConfirming = pending?.path === file.path && pending.side === side
      if (isConfirming) {
        return [
          <Button
            key={`confirm:${id}`}
            label={side === 'untracked' ? 'Delete file' : 'Discard changes'}
            variant="primary"
            onPress={() => void restoreFile($, file, side)}
          />,
          <Button key={`cancel:${id}`} label="Cancel" onPress={() => void update($, pendingRestore, () => null)} />,
        ]
      }
      const actions = []
      if (isOpen) {
        actions.push(
          iconButton(`mention:${id}`, 'mention', 'Mention this file in the prompt', () =>
            void $.prompt.fill({ text: `@${file.path} `, mode: 'insert' }),
          ),
        )
      }
      if (file.code !== 'D') {
        actions.push(fileLinkIcon(`edit:${id}`, file.path, 'Open file'))
      }
      if (side === 'unstaged' || side === 'untracked') {
        actions.push(
          iconButton(
            `restore:${id}`,
            side === 'untracked' ? 'delete' : 'discard',
            side === 'untracked' ? 'Delete file' : 'Discard changes',
            () => void update($, pendingRestore, () => ({ path: file.path, side })),
          ),
        )
      }
      if (side === 'staged') {
        actions.push(iconButton(`unstage:${id}`, 'unstage', 'Unstage', () => void unstageFile($, file)))
      } else {
        actions.push(iconButton(`stage:${id}`, 'stage', 'Stage', () => void stageFile($, file)))
      }
      return actions
    }

    /** "New", "Deleted" and the like: text inside the row's button, so a press on it opens the file. */
    function statusLabel(file: FileEntry) {
      const label = STATUS_LABEL[file.code]
      if (!label) return null
      return (
        <Text key="status" size="footnote" color={label.color}>
          {`\u00a0\u00a0\u00a0${label.text}`}
        </Text>
      )
    }

    function fileRow(file: FileEntry, side: Side) {
      const id = `${side}:${file.path}`
      const isOpen = pick?.path === file.path && pick.side === side
      const icon = fileTypeIcon(file.path)
      return (
        <Box key={`file:${id}`} flexDirection="column">
          {listRow({
            key: `open:${id}`,
            // Short on purpose: a label counts toward the pane's 100,000 drawn characters,
            // and without one the app builds it from the whole row's text.
            label: 'Toggle diff',
            onPress: () => void selectFile($, { path: file.path, side }),
            icon,
            isOpen,
            isSelected: isOpen,
            content: [
              <Text key="path">{file.path}</Text>,
              file.added ? (
                <Text key="added" size="footnote" color={ADDED_COLOR}>{`  +${file.added}`}</Text>
              ) : null,
              file.deleted ? (
                <Text key="deleted" size="footnote" color={DELETED_COLOR}>{`\u00a0-${file.deleted}`}</Text>
              ) : null,
              statusLabel(file),
            ],
            right: fileActions(file, side, id, isOpen),
          })}
          {isOpen && view && view.path === file.path && view.side === side ? diffBlock(view) : null}
        </Box>
      )
    }

    function section(side: Side, files: FileEntry[], bulk?: { icon: ActionIcon; tip: string; run: () => void }) {
      if (files.length === 0) return null
      const isClosed = closedSections.includes(side)
      // One page at a time: every drawn character, icon markup included, counts toward the pane's 100,000.
      const pageCount = Math.max(1, Math.ceil(files.length / SECTION_PAGE_ROWS))
      const page = Math.min(sectionRows[side] ?? 0, pageCount - 1)
      const first = page * SECTION_PAGE_ROWS
      const shown = isClosed ? [] : files.slice(first, first + SECTION_PAGE_ROWS)
      return (
        <Box key={`section:${side}`} flexDirection="column">
          {listRow({
            key: `section:${side}`,
            label: `${isClosed ? 'Show' : 'Hide'} ${SECTION_TITLE[side]}`,
            onPress: () =>
              void update($, collapsed, current =>
                current.includes(side) ? current.filter(one => one !== side) : [...current, side],
              ),
            icon: null,
            isOpen: !isClosed,
            content: (
              <Text weight="semibold" size="footnote" dimColor>
                {`${SECTION_TITLE[side].toUpperCase()}  ${files.length}`}
              </Text>
            ),
            right: bulk ? iconButton(`bulk:${side}`, bulk.icon, bulk.tip, bulk.run) : null,
          })}
          {shown.map(file => fileRow(file, side))}
          {pageCount > 1 && !isClosed ? (
            <Box key={`pages:${side}`} flexDirection="row" alignItems="center" gap={2} paddingX={1} paddingY="sm">
              {page > 0 ? (
                <Button
                  key={`prev:${side}`}
                  label="Previous"
                  plain
                  dimColor
                  onPress={() => void update($, sectionRowsAtom, current => ({ ...current, [side]: page - 1 }))}
                />
              ) : null}
              <Text size="footnote" dimColor>
                {`${first + 1}\u2013${first + shown.length} of ${files.length}`}
              </Text>
              {page < pageCount - 1 ? (
                <Button
                  key={`next:${side}`}
                  label="Next"
                  plain
                  dimColor
                  onPress={() => void update($, sectionRowsAtom, current => ({ ...current, [side]: page + 1 }))}
                />
              ) : null}
            </Box>
          ) : null}
        </Box>
      )
    }

    function codeLine(options: {
      line: DiffLine
      tokens: Token[]
      width: number
      key: string
      ordinal: number
      selectionKey: string
      extra?: RenderChildren
    }) {
      const { line, tokens, width, key, ordinal } = options
      const changed = line.kind === 'add' || line.kind === 'del'
      const number = line.kind === 'del' ? line.oldNo : line.newNo
      const isPicked = picked?.key === options.selectionKey && ordinal >= picked.from && ordinal <= picked.to
      const background = isPicked ? PICKED_BACKGROUND : changed ? LINE_BACKGROUND[line.kind as 'add' | 'del'] : undefined
      return (
        <Box key={key} flexDirection="row" position="relative" {...(background ? { backgroundColor: background } : {})}>
          <Button
            key={`num:${key}`}
            label={String(number ?? '')}
            plain
            onPress={() => void pickLine($, options.selectionKey, ordinal)}
          >
            <Text mono size="footnote">
              {changed ? <Text color={LINE_ACCENT[line.kind as 'add' | 'del']}>{'▎'}</Text> : ' '}
              {changed ? (
                <Text color={LINE_NUMBER[line.kind as 'add' | 'del']}>{pad(number, width)}</Text>
              ) : (
                <Text dimColor>{pad(number, width)}</Text>
              )}
            </Text>
          </Button>
          <Box flexGrow={1} flexShrink={1} paddingLeft={2}>
            <Text mono size="footnote">
              {tokens.map((token, index) => {
                const text = index === 0 ? keepIndent(token.text) : token.text
                const color = TOKEN_COLOR[token.kind]
                if (!color) return text
                return ITALIC_KINDS.has(token.kind) ? (
                  <Text color={color} italic>
                    {text}
                  </Text>
                ) : (
                  <Text color={color}>{text}</Text>
                )
              })}
            </Text>
          </Box>
          {options.extra}
        </Box>
      )
    }

    function diffBlock(shown: NonNullable<DiffView>) {
      const body = diffBody && diffBody.key === `${shown.side}:${shown.path}` ? diffBody : null
      if (shown.isLoading || !body) {
        return (
          <Box key="diff" paddingX={3} paddingY={1}>
            <Text dimColor size="footnote">
              {shown.error || 'Loading the diff...'}
            </Text>
          </Box>
        )
      }
      if (shown.error || shown.isBinary || body.hunks.length === 0) {
        const message = shown.error || (shown.isBinary ? 'Binary file. No text diff.' : 'No textual changes.')
        return (
          <Box key="diff" paddingX={3} paddingY={1}>
            {shown.error ? (
              <Text color={DELETED_COLOR} size="footnote">
                {message}
              </Text>
            ) : (
              <Text dimColor size="footnote">
                {message}
              </Text>
            )}
          </Box>
        )
      }

      const selectionKey = body.key
      const fileLines = body.fileLines
      const hunks = body.hunks.map(parseHunk)
      const ranges = body.hunks.map(hunk => hunkRange(hunk.split('\n', 1)[0] ?? ''))
      const gaps = fileLines ? gapsAround(ranges, fileLines.length) : []
      const gapBefore = new Map<number, Gap>()
      let endGap: Gap | undefined
      for (const gap of gaps) {
        if (gap.id === 'end') endGap = gap
        else gapBefore.set(Number(gap.id.slice('before:'.length)), gap)
      }
      const biggest = Math.max(1, fileLines?.length ?? 0, ...ranges.map(range => Math.max(range.oldEnd, range.newEnd)))
      const width = String(biggest).length
      const states = { old: newHighlightState(), new: newHighlightState() }
      const rows: RenderChildren[] = []
      /** Every drawn code line in order, for turning a line pick into prompt text. */
      const drawn: DiffLine[] = []
      let budget = limit
      let hidden = 0

      function contextTokens(text: string): Token[] {
        highlightLine(text, shown.path, states.old)
        return highlightLine(text, shown.path, states.new)
      }

      function pushLine(line: DiffLine, tokens: Token[], key: string, extra?: RenderChildren) {
        const ordinal = drawn.length
        drawn.push(line)
        return codeLine({ line, tokens, width, key, ordinal, selectionKey, extra })
      }

      function gapToggle(gap: Gap, isOpen: boolean) {
        const count = gap.newTo - gap.newFrom
        const noun = count === 1 ? 'line' : 'lines'
        return (
          <Box key={`gaprow:${gap.id}`} flexDirection="column" alignItems="stretch" backgroundColor={GAP_TINT}>
            <Button
              key={`gap:${gap.id}`}
              label={`${isOpen ? 'Hide' : 'Show'} ${count} unmodified ${noun}`}
              plain
              dimColor
              onPress={() =>
                void update($, expanded, current =>
                  isOpen ? current.filter(one => one !== gap.id) : [...current, gap.id],
                )
              }
            >
              <Text size="footnote">{` ↕  ${isOpen ? 'Hide ' : ''}${count} unmodified ${noun}`}</Text>
            </Button>
          </Box>
        )
      }

      function gapRows(gap: Gap) {
        const lines = fileLines ?? []
        const isOpen = openGaps.includes(gap.id)
        rows.push(gapToggle(gap, isOpen))
        if (!isOpen) {
          // Keep the highlighter's state right even for lines left folded.
          if (gap.id !== 'end') {
            for (let number = gap.newFrom; number < gap.newTo; number += 1) contextTokens(lines[number - 1] ?? '')
          }
          return
        }
        for (let number = gap.newFrom; number < gap.newTo; number += 1) {
          const text = lines[number - 1] ?? ''
          const tokens = contextTokens(text)
          if (budget <= 0) {
            hidden += 1
            continue
          }
          budget -= 1
          const line: DiffLine = { kind: 'ctx', text, oldNo: gap.oldFrom + (number - gap.newFrom), newNo: number }
          rows.push(pushLine(line, tokens, `g:${gap.id}:${number}`))
        }
      }

      hunks.forEach((hunk, index) => {
        const gap = gapBefore.get(index)
        if (gap) gapRows(gap)
        else if (index > 0 && !fileLines) {
          rows.push(
            <Box key={`sep:${index}`} backgroundColor={GAP_TINT} paddingX={1}>
              <Text dimColor size="footnote">
                {'⋯'}
              </Text>
            </Box>,
          )
        }
        const scope = `hunk:${index}`
        hunk.lines.forEach((line, lineIndex) => {
          let tokens: Token[]
          if (line.kind === 'del') tokens = highlightLine(line.text, shown.path, states.old)
          else if (line.kind === 'add') tokens = highlightLine(line.text, shown.path, states.new)
          else if (line.kind === 'note') tokens = [{ text: line.text, kind: 'comment' }]
          else tokens = contextTokens(line.text)
          if (budget <= 0) {
            hidden += 1
            return
          }
          budget -= 1
          // The first line of each change carries "add to prompt", shown on hover.
          const extra =
            lineIndex === 0 ? (
              <Box position="absolute" right={1} top={0} display="none" hover={{ scope, display: 'flex' }}>
                {iconButton(`ask:${index}`, 'prompt', 'Add this change to the prompt', () =>
                  void $.prompt.fill({ text: hunkPromptText(shown.path, shown.side, body.hunks[index] ?? ''), mode: 'insert' }),
                )}
              </Box>
            ) : undefined
          rows.push(
            <Box key={`hl:${index}:${lineIndex}`} hover={{ scope }}>
              {pushLine(line, tokens, `l:${index}:${lineIndex}`, extra)}
            </Box>,
          )
        })
      })
      if (endGap) gapRows(endGap)

      const pickedLines = picked && picked.key === selectionKey ? drawn.slice(picked.from, picked.to + 1) : []
      function pickedPromptText(): string {
        const numbers = pickedLines.map(line => line.newNo ?? line.oldNo).filter((value): value is number => value != null)
        const range = numbers.length > 0 ? `lines ${Math.min(...numbers)}-${Math.max(...numbers)}` : 'selected lines'
        const body = pickedLines.map(line => `${diffMarker(line.kind)}${line.text}`).join('\n')
        return `\n${shown.path} ${range}:\n\`\`\`diff\n${body}\n\`\`\`\n`
      }

      return (
        <Box key="diff" flexDirection="column" marginBottom={1}>
          {pickedLines.length > 0 ? (
            <Box key="picked" flexDirection="row" alignItems="center" gap={2} paddingX={2} paddingY={1} backgroundColor={PICKED_BACKGROUND}>
              <Box flexGrow={1}>
                <Text size="footnote">
                  {pickedLines.length === 1
                    ? '1 line selected. Click another line number to select a range.'
                    : `${pickedLines.length} lines selected`}
                </Text>
              </Box>
              <Button key="picked-add" label="Add to prompt" onPress={() => void $.prompt.fill({ text: pickedPromptText(), mode: 'insert' })} />
              <Button key="picked-clear" label="Clear" onPress={() => void update($, lineSelection, () => null)} />
            </Box>
          ) : null}
          {rows}
          {hidden > 0 ? (
            <Box paddingX={3} paddingY={1}>
              <Button
                key="more-lines"
                label={`Show ${Math.min(hidden, DIFF_PAGE_LINES)} more lines (${hidden} hidden)`}
                plain
                dimColor
                onPress={() => void update($, diffLimit, current => current + DIFF_PAGE_LINES)}
              />
            </Box>
          ) : null}
          {shown.isTruncated ? (
            <Box paddingX={3}>
              <Text dimColor size="footnote">
                The rest of this diff is too long to show here.
              </Text>
            </Box>
          ) : null}
          {diffEndBar(shown)}
        </Box>
      )
    }

    /**
     * The end of an open diff repeats its main action, so a long file can be
     * staged without scrolling back up. (A pane can't pin a header: a Box is
     * only ever relative or absolute.)
     */
    function diffEndBar(shown: NonNullable<DiffView>) {
      const file = findEntry(repo, shown)
      if (!file) return null
      const id = `${shown.side}:${shown.path}`
      return (
        <Box key="diff-end" flexDirection="row" alignItems="center" gap={2} paddingX={2} paddingY="sm" backgroundColor={GAP_TINT}>
          <Box flexGrow={1} flexShrink={1}>
            <Text dimColor size="footnote" wrap="truncate-start">
              {`End of ${shown.path}`}
            </Text>
          </Box>
          <Button
            key={`top:${id}`}
            label="Back to top"
            plain
            dimColor
            onPress={() => void $.ui.scroll({ in: PANE, to: { key: `open:${id}` }, block: 'start' })}
          />
          {shown.side === 'staged' ? (
            <Button key={`end-unstage:${id}`} label="Unstage" onPress={() => void unstageFile($, file)} />
          ) : (
            <Button key={`end-stage:${id}`} label="Stage" variant="primary" onPress={() => void stageFile($, file)} />
          )}
        </Box>
      )
    }

    const totalChanges = repo.staged.length + repo.unstaged.length + repo.untracked.length + repo.conflicted.length
    const aheadBehind = [repo.ahead ? `\u2191${repo.ahead}` : '', repo.behind ? `\u2193${repo.behind}` : '']
      .filter(Boolean)
      .join(' ')
    // No upstream yet: the branch is published on the first push.
    // Only when there is something to send: a first push with no commits would just create the branch.
    const canPush = repo.branch !== '' && repo.branch !== 'detached HEAD' && repo.unpushed > 0

    const header = (
      <Box key="header" flexDirection="column" paddingX={1} paddingTop={1} gap={1}>
        <Box flexDirection="row" alignItems="center" gap={1}>
          {Svg ? <Svg source={ACTION_SVG.branch} alt="Branch" width={16} height={16} /> : <Text dimColor>{ACTION_GLYPH.branch}</Text>}
          <Text dimColor size="footnote">
            Branch
          </Text>
          <Box flexGrow={1} flexShrink={1}>
            <Text weight="semibold" wrap="truncate-end">
              {repo.branch || 'no branch'}
            </Text>
          </Box>
          {aheadBehind ? (
            <Text dimColor size="footnote">
              {aheadBehind}
            </Text>
          ) : null}
          {working ? (
            <Text dimColor size="footnote">
              {`${working}...`}
            </Text>
          ) : null}
          {iconButton('refresh', 'refresh', 'Refresh', () => void refresh($, { force: true }))}
        </Box>
        <Box flexDirection="row" alignItems="flex-start" gap={1}>
          {/*
            Two rows on purpose: the app stretches a multi-line field to fill its
            row, while a one-line field keeps the browser's ~20-character width.
            No submitLabel: the app draws one as a second submit button. Enter
            commits; Shift+Enter adds a line.
          */}
          <Box flexGrow={1} flexShrink={1} flexDirection="column" alignItems="stretch">
            <Input
              key={`commit-message:${round}`}
              placeholder={repo.staged.length > 0 ? `Commit message (${repo.staged.length} staged)` : 'Commit message (stage files first)'}
              value={message}
              rows={2}
              onInput={text => {
                void update($, commitMessage, () => text)
                if (text.length > 0 && committed) void update($, lastCommit, () => null)
              }}
              onSubmit={text => void commitStaged($, text)}
            />
          </Box>
          {/* Commit, and under it Push once there is something to push. */}
          <Box flexDirection="column" alignItems="stretch" gap={1}>
            <Button key="commit" label="Commit" variant="primary" onPress={() => void commitStaged($, message)} />
            {canPush ? (
              <Box key="push-wrap" position="relative" flexDirection="column" alignItems="stretch">
                <Button
                  key="push"
                  label={`Push \u2191${repo.unpushed}`}
                  onPress={() => void pushBranch($)}
                />
                {tooltip(
                  repo.upstream
                    ? `Push ${repo.unpushed} to ${repo.upstream}`
                    : `Push ${repo.unpushed} and create the branch on origin`,
                )}
              </Box>
            ) : null}
          </Box>
        </Box>
        {committed ? (
          <Text key="committed" size="footnote" color={ADDED_COLOR} wrap="truncate-end">
            {`\u2713 Committed${committed.sha ? ` ${committed.sha}` : ''} \u00b7 ${committed.subject}`}
          </Text>
        ) : null}
        {pushed ? (
          <Text key="pushed" size="footnote" color={pushed.ok ? ADDED_COLOR : DELETED_COLOR} wrap="truncate-end">
            {pushed.ok ? `\u2713 ${pushed.text}` : pushed.text}
          </Text>
        ) : null}
        <Box flexDirection="row" alignItems="center" gap={2}>
          <Button
            key="ask-commit"
            label="Ask Claude to commit"
            plain
            dimColor
            onPress={() =>
              void $.prompt.fill({
                text: 'Look at the staged changes (git diff --cached), write a concise commit message for them in this repo\'s style, and commit.',
                mode: 'replace',
              })
            }
          />
        </Box>
      </Box>
    )

    return (
      <Box flexDirection="column">
        {header}
        {repo.error ? <Text color={DELETED_COLOR}>{repo.error}</Text> : null}
        {totalChanges === 0 ? (
          <Box paddingX={1}>
            <Text dimColor>No changes. The working tree is clean.</Text>
          </Box>
        ) : null}
        {section('conflicted', repo.conflicted)}
        {section('staged', repo.staged, {
          icon: 'unstage',
          tip: 'Unstage all',
          run: () => void act($, 'Unstage all', ['git', 'restore', '--staged', '--', ':/']),
        })}
        {section('unstaged', repo.unstaged, {
          icon: 'stage',
          tip: 'Stage all changes',
          run: () => void act($, 'Stage all changes', ['git', 'add', '-u', '--', ':/']),
        })}
        {section('untracked', repo.untracked, {
          icon: 'stage',
          tip: 'Stage all untracked files',
          run: () => void act($, 'Stage untracked files', ['git', 'add', '--', ...repo.untracked.map(file => file.path)]),
        })}
      </Box>
    )
  })
}
