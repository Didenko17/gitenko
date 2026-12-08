export type Side = 'staged' | 'unstaged' | 'untracked' | 'conflicted'

export type FileEntry = {
  path: string
  /** The old path of a rename or copy. */
  origPath?: string
  /** One letter: M, A, D, R, C, T, U or ?. */
  code: string
  /** Lines added and deleted on this side; absent for binary files. */
  added?: number
  deleted?: number
}

export type RepoStatus = {
  isRepo: boolean
  root: string
  branch: string
  upstream: string
  ahead: number
  behind: number
  /** Commits on HEAD that no remote has: what a push would send. */
  unpushed: number
  staged: FileEntry[]
  unstaged: FileEntry[]
  untracked: FileEntry[]
  conflicted: FileEntry[]
  error: string
}

export type Selected = { path: string; side: Side } | null

/** What the drawing needs to know about the open diff. Its text lives in the module, not in state. */
export type DiffView = {
  path: string
  side: Side
  isBinary: boolean
  isTruncated: boolean
  error: string
  isLoading: boolean
  /** Bumped when the module's copy of the diff text changes, so the pane redraws. */
  version: number
} | null

/** Lines picked by their numbers in the open diff, as positions in the drawn order. */
export type LineSelection = { key: string; from: number; to: number } | null

declare module 'claude-code' {
  interface PluginState {
    'gitenko': {
      status: RepoStatus
      selected: Selected
      diff: DiffView
      pendingRestore: Selected
      busy: string
      diffLimit: number
      expanded: string[]
      collapsed: string[]
      sectionRows: Record<string, number>
      commitMessage: string
      commitRound: number
      lastCommit: { sha: string; subject: string } | null
      pushResult: { ok: boolean; text: string } | null
      lineSelection: LineSelection
    }
  }
}
