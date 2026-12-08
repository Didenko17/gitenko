import type { FileEntry, RepoStatus, Side } from '../types'

/** One drawing holds at most 100000 characters; leave room for the file list. */
export const DIFF_CHAR_BUDGET = 60_000

export function emptyStatus(): RepoStatus {
  return {
    isRepo: false,
    root: '',
    branch: '',
    upstream: '',
    ahead: 0,
    behind: 0,
    unpushed: 0,
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: [],
    error: '',
  }
}

/**
 * Parses `git status --porcelain=v2 --branch -z --untracked-files=all`.
 * Records are NUL-separated; a rename or copy ("2") is followed by its old path.
 */
export function parseStatus(raw: string, root: string): RepoStatus {
  const status: RepoStatus = { ...emptyStatus(), isRepo: true, root }
  const records = raw.split('\0')
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] ?? ''
    if (record.length === 0) continue
    if (record.startsWith('# branch.head ')) {
      const head = record.slice('# branch.head '.length)
      status.branch = head === '(detached)' ? 'detached HEAD' : head
    } else if (record.startsWith('# branch.upstream ')) {
      status.upstream = record.slice('# branch.upstream '.length)
    } else if (record.startsWith('# branch.ab ')) {
      const [ahead, behind] = record.slice('# branch.ab '.length).split(' ')
      status.ahead = Math.abs(Number.parseInt(ahead ?? '0', 10)) || 0
      status.behind = Math.abs(Number.parseInt(behind ?? '0', 10)) || 0
    } else if (record.startsWith('1 ')) {
      // 1 XY sub mH mI mW hH hI path
      const fields = record.split(' ')
      addChanged(status, fields[1] ?? '..', fields.slice(8).join(' '))
    } else if (record.startsWith('2 ')) {
      // 2 XY sub mH mI mW hH hI Xscore path, then the old path as the next record
      const fields = record.split(' ')
      const origPath = records[index + 1]
      index += 1
      addChanged(status, fields[1] ?? '..', fields.slice(9).join(' '), origPath)
    } else if (record.startsWith('u ')) {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const fields = record.split(' ')
      status.conflicted.push({ path: fields.slice(10).join(' '), code: 'U' })
    } else if (record.startsWith('? ')) {
      status.untracked.push({ path: record.slice(2), code: '?' })
    }
  }
  return status
}

function addChanged(status: RepoStatus, xy: string, path: string, origPath?: string): void {
  const indexCode = xy[0] ?? '.'
  const worktreeCode = xy[1] ?? '.'
  if (indexCode !== '.') status.staged.push(entry(path, indexCode, origPath))
  if (worktreeCode !== '.') status.unstaged.push(entry(path, worktreeCode, origPath))
}

function entry(path: string, code: string, origPath?: string): FileEntry {
  return origPath ? { path, code, origPath } : { path, code }
}

/** The argv that prints one file's diff for the side it was picked from. */
export function diffArgv(path: string, side: Side, origPath?: string): string[] {
  const base = ['git', '-c', 'core.quotepath=off', 'diff', '--no-color', '--no-ext-diff']
  if (side === 'untracked') return [...base, '--no-index', '--', '/dev/null', path]
  const paths = origPath ? [origPath, path] : [path]
  if (side === 'staged') return [...base, '--cached', '-M', '--', ...paths]
  return [...base, '--', ...paths]
}

/**
 * Keeps only the hunks (the drawing reads `@@` hunks), cut at a hunk boundary
 * once the budget is spent.
 */
export function splitHunks(
  diffText: string,
  budget = DIFF_CHAR_BUDGET,
): { hunks: string[]; isBinary: boolean; isTruncated: boolean } {
  if (/^Binary files .* differ$/m.test(diffText) || diffText.includes('GIT binary patch')) {
    return { hunks: [], isBinary: true, isTruncated: false }
  }
  const hunks: string[] = []
  let current: string[] | null = null
  for (const line of diffText.split('\n')) {
    if (line.startsWith('@@')) {
      if (current) hunks.push(current.join('\n'))
      current = [line]
    } else if (current && (line.startsWith(' ') || line.startsWith('+') || line.startsWith('-') || line.startsWith('\\'))) {
      current.push(line)
    } else if (current && line.length === 0) {
      continue
    } else if (current) {
      // A new file header inside the output (renames): close the hunk.
      hunks.push(current.join('\n'))
      current = null
    }
  }
  if (current) hunks.push(current.join('\n'))

  const kept: string[] = []
  let used = 0
  for (const hunk of hunks) {
    if (used + hunk.length > budget && kept.length > 0) {
      return { hunks: kept, isBinary: false, isTruncated: true }
    }
    kept.push(hunk.length > budget ? hunk.slice(0, hunk.lastIndexOf('\n', budget)) : hunk)
    used += hunk.length
  }
  return { hunks: kept, isBinary: false, isTruncated: false }
}

/** `+12 -3` for a hunk header like `@@ -10,5 +10,14 @@`. */
export function hunkLabel(hunk: string): string {
  const header = hunk.split('\n', 1)[0] ?? ''
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@\s?(.*)$/.exec(header)
  if (!match) return header
  const context = match[4] ? ` ${match[4]}` : ''
  return `Line ${match[2]}${context}`
}

/** What "Add to prompt" puts in the prompt box for one hunk. */
export function hunkPromptText(path: string, side: Side, hunk: string): string {
  const where = side === 'staged' ? 'staged' : side === 'untracked' ? 'new file' : 'unstaged'
  return `\n${path} (${where}):\n\`\`\`diff\n${hunk}\n\`\`\`\n`
}

export function splitPath(path: string): { name: string; folder: string } {
  const slash = path.lastIndexOf('/')
  if (slash < 0) return { name: path, folder: '' }
  return { name: path.slice(slash + 1), folder: path.slice(0, slash) }
}

export type DiffLine = { kind: 'add' | 'del' | 'ctx' | 'note'; text: string; oldNo: number | null; newNo: number | null }

/** One hunk as rows: line numbers on both sides, the +/- marker taken off. */
export function parseHunk(hunk: string): { header: string; context: string; lines: DiffLine[] } {
  const [header = '', ...body] = hunk.split('\n')
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@\s?(.*)$/.exec(header)
  let oldNo = match ? Number(match[1]) : 0
  let newNo = match ? Number(match[2]) : 0
  const lines: DiffLine[] = []
  for (const raw of body) {
    const marker = raw[0]
    const text = raw.slice(1)
    if (marker === '+') {
      lines.push({ kind: 'add', text, oldNo: null, newNo })
      newNo += 1
    } else if (marker === '-') {
      lines.push({ kind: 'del', text, oldNo, newNo: null })
      oldNo += 1
    } else if (marker === '\\') {
      lines.push({ kind: 'note', text: raw.slice(2), oldNo: null, newNo: null })
    } else {
      lines.push({ kind: 'ctx', text, oldNo, newNo })
      oldNo += 1
      newNo += 1
    }
  }
  return { header, context: match?.[3] ?? '', lines }
}

/** What the status letter shows: N for a new file, whether staged or not. */
export function displayCode(code: string): string {
  return code === '?' || code === 'A' ? 'N' : code
}

/** Parses `git diff --numstat -z`: added and deleted lines per path (binary files have none). */
export function parseNumstat(raw: string): Record<string, { added: number; deleted: number }> {
  const counts: Record<string, { added: number; deleted: number }> = {}
  const records = raw.split('\0')
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] ?? ''
    if (record.length === 0) continue
    const [added = '', deleted = '', path = ''] = record.split('\t')
    let target = path
    if (path === '') {
      // A rename: the old path and the new path follow as their own records.
      target = records[index + 2] ?? ''
      index += 2
    }
    if (added === '-' || target === '') continue
    counts[target] = { added: Number(added) || 0, deleted: Number(deleted) || 0 }
  }
  return counts
}

/** Parses `wc -l -- files...`: line counts per path, skipping the total. */
export function parseLineCounts(raw: string): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const line of raw.split('\n')) {
    const match = /^\s*(\d+)\s(.+)$/.exec(line)
    if (!match || match[2] === 'total') continue
    counts[match[2] ?? ''] = Number(match[1])
  }
  return counts
}

const BINARY_EXTENSIONS = new Set(
  'png jpg jpeg gif webp ico icns bmp tiff pdf zip gz tgz woff woff2 ttf otf eot mp3 mp4 mov webm wasm'.split(' '),
)

export function isProbablyBinary(path: string): boolean {
  const extension = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
  return BINARY_EXTENSIONS.has(extension)
}

export type FileIcon = { glyph: string; color: string }

/** A small text icon per file type, in the spirit of an editor's file icons. */
export function fileIcon(path: string): FileIcon {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : ''
  const isTest = /\.(test|spec)\.[jt]sx?$/.test(name)
  if (extension === 'ts' || extension === 'mts' || extension === 'cts') {
    return { glyph: 'TS', color: isTest ? '#E37933' : '#4D9DE0' }
  }
  if (extension === 'tsx' || extension === 'jsx') return { glyph: '⚛︎', color: isTest ? '#E37933' : '#4EC9B0' }
  if (['js', 'mjs', 'cjs'].includes(extension)) return { glyph: 'JS', color: '#CBCB41' }
  if (['css', 'scss', 'less'].includes(extension)) return { glyph: '#', color: '#E44D8A' }
  if (['md', 'mdx'].includes(extension)) return { glyph: 'M↓', color: '#519ABA' }
  if (['json', 'jsonc'].includes(extension)) return { glyph: '{}', color: '#CBCB41' }
  if (['yml', 'yaml'].includes(extension)) return { glyph: '!', color: '#A074C4' }
  if (extension === 'sql') return { glyph: '⛁︎', color: '#DAD8D8' }
  if (extension === 'prisma') return { glyph: '◭︎', color: '#4EC9B0' }
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico'].includes(extension)) return { glyph: '▣︎', color: '#4EC9B0' }
  if (name.startsWith('.env')) return { glyph: '⚙︎', color: '#CBCB41' }
  if (['sh', 'bash', 'zsh'].includes(extension)) return { glyph: '$', color: '#89E051' }
  return { glyph: '•', color: '#8B8B8B' }
}

export type HunkRange = { oldStart: number; oldEnd: number; newStart: number; newEnd: number }

/** Where each hunk sits in the old and new file: first line and one past the last, 1-based. */
export function hunkRange(header: string): HunkRange {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(header)
  const oldStartRaw = Number(match?.[1] ?? 1)
  const oldCount = match?.[2] === undefined ? 1 : Number(match[2])
  const newStartRaw = Number(match?.[3] ?? 1)
  const newCount = match?.[4] === undefined ? 1 : Number(match[4])
  // A count of 0 names the line before the empty range.
  const oldStart = oldCount === 0 ? oldStartRaw + 1 : oldStartRaw
  const newStart = newCount === 0 ? newStartRaw + 1 : newStartRaw
  return { oldStart, oldEnd: oldStart + oldCount, newStart, newEnd: newStart + newCount }
}

export type Gap = { id: string; newFrom: number; newTo: number; oldFrom: number }

/**
 * The unchanged stretches around and between hunks, in new-file line numbers
 * (`newTo` exclusive). `totalLines` is the new file's length.
 */
export function gapsAround(ranges: HunkRange[], totalLines: number): Gap[] {
  const gaps: Gap[] = []
  let newCursor = 1
  let oldCursor = 1
  ranges.forEach((range, index) => {
    if (range.newStart > newCursor) {
      gaps.push({ id: `before:${index}`, newFrom: newCursor, newTo: range.newStart, oldFrom: oldCursor })
    }
    newCursor = range.newEnd
    oldCursor = range.oldEnd
  })
  if (totalLines + 1 > newCursor && ranges.length > 0) {
    gaps.push({ id: 'end', newFrom: newCursor, newTo: totalLines + 1, oldFrom: oldCursor })
  }
  return gaps
}
