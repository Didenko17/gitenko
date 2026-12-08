import { expect, test } from 'claude-code/testing'

import { diffArgv, displayCode, gapsAround, hunkLabel, hunkRange, parseHunk, parseLineCounts, parseNumstat, parseStatus, splitHunks } from './git'
import { highlightLine, newHighlightState } from './highlight'
import type { Token } from './highlight'

function ran(stdout: string) {
  return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
}

const PANE = {
  plugin: 'gitenko',
  component: 'Pane',
  requestId: 'gitenko',
  props: {
    title: 'Gitenko',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const STATUS = [
  '# branch.oid abc',
  '# branch.head feature/x',
  '# branch.upstream origin/feature/x',
  '# branch.ab +2 -1',
  '1 M. N... 100644 100644 100644 aaa bbb lib/staged.ts',
  '1 .M N... 100644 100644 100644 aaa bbb lib/changed.ts',
  '1 MM N... 100644 100644 100644 aaa bbb app/both.tsx',
  '2 R. N... 100644 100644 100644 aaa bbb R100 lib/new name.ts',
  'lib/old name.ts',
  '? docs/new.md',
  '',
].join('\0')

const DIFF = [
  'diff --git a/lib/changed.ts b/lib/changed.ts',
  'index 1..2 100644',
  '--- a/lib/changed.ts',
  '+++ b/lib/changed.ts',
  '@@ -1,2 +1,2 @@ export function one()',
  '-old',
  '+new',
  ' same',
  '@@ -10,1 +10,2 @@',
  ' ten',
  '+eleven',
  '',
].join('\n')

test('parses branch, staged, unstaged, renames and untracked files', async () => {
  const repo = parseStatus(STATUS, '/repo')
  expect(repo.branch).toBe('feature/x')
  expect(repo.ahead).toBe(2)
  expect(repo.behind).toBe(1)
  expect(repo.staged.map(file => file.path)).toEqual(['lib/staged.ts', 'app/both.tsx', 'lib/new name.ts'])
  expect(repo.staged[2]).toEqual({ path: 'lib/new name.ts', code: 'R', origPath: 'lib/old name.ts' })
  expect(repo.unstaged.map(file => file.path)).toEqual(['lib/changed.ts', 'app/both.tsx'])
  expect(repo.untracked).toEqual([{ path: 'docs/new.md', code: '?' }])
})

test('keeps only hunks, labels them, and spots binary files', async () => {
  const split = splitHunks(DIFF)
  expect(split.hunks.length).toBe(2)
  expect(split.hunks[0]?.startsWith('@@ -1,2 +1,2 @@')).toBe(true)
  expect(hunkLabel(split.hunks[0] ?? '')).toBe('Line 1 export function one()')
  expect(splitHunks('Binary files a/x.png and b/x.png differ\n').isBinary).toBe(true)
  expect(splitHunks(DIFF, 40).isTruncated).toBe(true)
})

test('asks git for the right diff per side', async () => {
  expect(diffArgv('a.ts', 'staged')).toContain('--cached')
  expect(diffArgv('a.ts', 'untracked')).toContain('--no-index')
  expect(diffArgv('b.ts', 'staged', 'a.ts').slice(-2)).toEqual(['a.ts', 'b.ts'])
})

test('lists files, stages one, and shows a diff on every surface', async ($, on) => {
  const commands: string[][] = []
  on('command.register', () => ({ value: { command: 'git' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.every', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    const argv = [...e.argv]
    commands.push(argv)
    if (argv.includes('rev-parse')) return ran('/repo\n')
    if (argv.includes('status')) return ran(STATUS)
    if (argv.includes('diff')) return ran(DIFF)
    return ran('')
  })

  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /feature\/x/ })).toBeDefined()
    expect(await ui.find({ key: 'stage:unstaged:lib/changed.ts' })).toBeDefined()
    expect(await ui.find({ key: 'unstage:staged:lib/staged.ts' })).toBeDefined()

    await ui.press({ key: 'stage:unstaged:lib/changed.ts' })
    expect(commands.some(argv => argv.join(' ') === 'git add -A -- lib/changed.ts')).toBe(true)

    await ui.press({ key: 'open:unstaged:lib/changed.ts' })
    expect(await ui.find({ key: 'ask:0' })).toBeDefined()
    expect(await ui.find({ key: 'ask:1' })).toBeDefined()
    await ui.press({ key: 'open:unstaged:lib/changed.ts' })
    expect(await ui.find({ key: 'ask:0' })).toBeUndefined()
    await ui.unmount()
  }
})

test('restore asks for confirmation before discarding', async ($, on) => {
  const commands: string[][] = []
  on('command.register', () => ({ value: { command: 'git' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.every', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    const argv = [...e.argv]
    commands.push(argv)
    if (argv.includes('rev-parse')) return ran('/repo\n')
    if (argv.includes('status')) return ran(STATUS)
    return ran('')
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'restore:unstaged:lib/changed.ts' })
  expect(commands.some(argv => argv.includes('restore') && argv.includes('--worktree'))).toBe(false)
  expect(await ui.find({ key: 'confirm:unstaged:lib/changed.ts' })).toBeDefined()

  await ui.press({ key: 'cancel:unstaged:lib/changed.ts' })
  expect(await ui.find({ key: 'confirm:unstaged:lib/changed.ts' })).toBeUndefined()

  await ui.press({ key: 'restore:unstaged:lib/changed.ts' })
  await ui.press({ key: 'confirm:unstaged:lib/changed.ts' })
  expect(
    commands.some(argv => argv.join(' ') === 'git restore --worktree -- lib/changed.ts'),
  ).toBe(true)
  await ui.unmount()
})

test('shows new files as N and strips diff markers into numbered rows', async () => {
  expect(displayCode('?')).toBe('N')
  expect(displayCode('A')).toBe('N')
  expect(displayCode('M')).toBe('M')
  const hunk = parseHunk('@@ -3,2 +3,3 @@ ctx\n same\n-old\n+new\n+more')
  expect(hunk.lines.map(line => [line.kind, line.text, line.oldNo, line.newNo])).toEqual([
    ['ctx', 'same', 3, 3],
    ['del', 'old', 4, null],
    ['add', 'new', null, 4],
    ['add', 'more', null, 5],
  ])
})

function kindOf(tokens: Token[], text: string): string | undefined {
  return tokens.find(token => token.text.trim() === text)?.kind
}

test('highlights TypeScript like an editor', async () => {
  const state = newHighlightState()
  const imported = highlightLine("import { UserMenu } from '@/components/UserMenu'", 'a.tsx', state)
  expect(kindOf(imported, 'import')).toBe('control')
  expect(kindOf(imported, 'UserMenu')).toBe('variable')
  expect(kindOf(imported, "'@/components/UserMenu'")).toBe('string')

  const call = highlightLine('const rows = await Promise.all([', 'a.ts', newHighlightState())
  expect(kindOf(call, 'const')).toBe('storage')
  expect(kindOf(call, 'rows')).toBe('variable')
  expect(kindOf(call, 'await')).toBe('control')
  expect(kindOf(call, 'Promise')).toBe('type')
  expect(kindOf(call, 'all')).toBe('function')

  const member = highlightLine('prisma.portfolio.findUnique({ where: { userId }, select: { id: true } }),', 'a.ts', newHighlightState())
  expect(kindOf(member, 'portfolio')).toBe('property')
  expect(kindOf(member, 'findUnique')).toBe('function')
  expect(member.find(token => token.text.includes('where'))?.kind).toBe('plain')
  expect(kindOf(member, 'true')).toBe('literal')

  const typed = highlightLine('function signInIsRecent(signedInAt: number | null, now: number): boolean {', 'a.ts', newHighlightState())
  expect(kindOf(typed, 'signInIsRecent')).toBe('function')
  expect(kindOf(typed, 'number')).toBe('type')
  expect(kindOf(typed, 'boolean')).toBe('type')

  const template = newHighlightState()
  const opened = highlightLine('const href = `${appBaseUrl()}/auth', 'a.ts', template)
  expect(kindOf(opened, 'appBaseUrl')).toBe('function')
  expect(highlightLine('still/in/template`', 'a.ts', template)[0]?.kind).toBe('string')

  const comment = newHighlightState()
  highlightLine('/* start', 'a.ts', comment)
  expect(highlightLine('still comment */ let', 'a.ts', comment)[0]?.kind).toBe('comment')
})

test('highlights JSX tags, attributes and text across lines', async () => {
  const state = newHighlightState()
  const line = highlightLine('    <PageHeader title="Orders" showBack={false} />', 'a.tsx', state)
  expect(kindOf(line, 'PageHeader')).toBe('component')
  expect(kindOf(line, 'title')).toBe('attribute')
  expect(kindOf(line, '"Orders"')).toBe('string')
  expect(kindOf(line, 'false')).toBe('literal')

  const nested = newHighlightState()
  highlightLine('return (', 'a.tsx', nested)
  const opening = highlightLine('  <div className={styles.container}>', 'a.tsx', nested)
  expect(kindOf(opening, 'div')).toBe('tag')
  expect(kindOf(opening, 'container')).toBe('property')
  const text = highlightLine('    Hello there, {name}', 'a.tsx', nested)
  expect(kindOf(text, 'Hello there,')).toBe('plain')
  expect(text.find(token => token.text.includes('name'))?.kind).toBe('plain')
  const closing = highlightLine('  </div>', 'a.tsx', nested)
  expect(kindOf(closing, 'div')).toBe('tag')

  const generic = highlightLine('const [rows, setRows] = useState<string[]>([])', 'a.tsx', newHighlightState())
  expect(kindOf(generic, 'useState')).toBe('function')
})

test('highlights CSS selectors, properties and values, and YAML keys', async () => {
  const css = newHighlightState()
  const selector = highlightLine('.banner:hover {', 'a.module.css', css)
  expect(kindOf(selector, '.banner')).toBe('selector')
  const declaration = highlightLine('  padding: 12px var(--gap) !important;', 'a.module.css', css)
  expect(kindOf(declaration, 'padding')).toBe('property')
  expect(kindOf(declaration, '12px')).toBe('number')
  expect(kindOf(declaration, 'var')).toBe('function')
  expect(kindOf(declaration, '--gap')).toBe('variable')
  const color = highlightLine('  color: #34d6be;', 'a.module.css', css)
  expect(kindOf(color, '#34d6be')).toBe('string')

  const yaml = highlightLine('      EMAIL_MODE: log # never real mail', 'ci.yml', newHighlightState())
  expect(kindOf(yaml, 'EMAIL_MODE')).toBe('storage')
  expect(kindOf(yaml, 'log')).toBe('string')
  expect(yaml[yaml.length - 1]?.kind).toBe('comment')
})

test('a long diff opens under its row, pages, and stays within the drawing bounds', async ($, on) => {
  const longDiff = ['@@ -1,0 +1,600 @@', ...Array.from({ length: 600 }, (_, index) => `+export const value${index} = 'text ${index}' // line`)].join('\n')
  on('command.register', () => ({ value: { command: 'git' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.every', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    const argv = [...e.argv]
    if (argv.includes('rev-parse')) return ran('/repo\n')
    if (argv.includes('status')) return ran(STATUS)
    if (argv.includes('diff')) return ran(longDiff)
    return ran('')
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /New$/ }))?.text?.trim()).toBe('New')
  await ui.press({ key: 'open:untracked:docs/new.md' })
  expect(await ui.find({ key: 'more-lines' })).toBeDefined()
  await ui.press({ key: 'more-lines' })
  expect(await ui.find({ key: 'more-lines' })).toBeDefined()
  await ui.press({ key: 'more-lines' })
  expect(await ui.find({ key: 'more-lines' })).toBeUndefined()
  await ui.unmount()
})

test('reads line counts from numstat and wc, renames included', async () => {
  const counts = parseNumstat('3\t1\tlib/a.ts\0-\t-\timg.png\0' + '2\t0\t\0old.ts\0new.ts\0')
  expect(counts['lib/a.ts']).toEqual({ added: 3, deleted: 1 })
  expect(counts['img.png']).toBeUndefined()
  expect(counts['new.ts']).toEqual({ added: 2, deleted: 0 })
  expect(parseLineCounts('      12 docs/new.md\n       4 a b.ts\n      16 total\n')).toEqual({ 'docs/new.md': 12, 'a b.ts': 4 })
})

test('finds the unmodified stretches around and between changes', async () => {
  const ranges = [hunkRange('@@ -4,7 +4,9 @@'), hunkRange('@@ -17,7 +19,7 @@')]
  expect(gapsAround(ranges, 40)).toEqual([
    { id: 'before:0', newFrom: 1, newTo: 4, oldFrom: 1 },
    { id: 'before:1', newFrom: 13, newTo: 19, oldFrom: 11 },
    { id: 'end', newFrom: 26, newTo: 41, oldFrom: 24 },
  ])
  expect(hunkRange('@@ -0,0 +1,3 @@')).toEqual({ oldStart: 1, oldEnd: 1, newStart: 1, newEnd: 4 })
})

test('a row shows counts, and unmodified lines expand on press', async ($, on) => {
  const file = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join('\n') + '\n'
  const middleDiff = ['@@ -10,3 +10,3 @@', ' line 10', '-old 11', '+line 11', ' line 12', ''].join('\n')
  on('command.register', () => ({ value: { command: 'git' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.every', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    const argv = [...e.argv]
    if (argv.includes('rev-parse')) return ran('/repo\n')
    if (argv.includes('status')) return ran(STATUS)
    if (argv.includes('--numstat') && !argv.includes('--cached')) return ran('1\t1\tlib/changed.ts\0')
    if (argv.includes('--numstat')) return ran('')
    if (argv[0] === 'wc') return ran('       7 docs/new.md\n')
    if (argv[0] === 'cat') return ran(file)
    if (argv.includes('diff')) return ran(middleDiff)
    return ran('')
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /\+7/ })).toBeDefined()
  await ui.press({ key: 'open:unstaged:lib/changed.ts' })
  expect(await ui.find({ key: 'gap:before:0' })).toBeDefined()
  expect(await ui.find({ key: 'gap:end' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^line 3$/ })).toBeUndefined()
  await ui.press({ key: 'gap:before:0' })
  expect(await ui.find({ type: 'Text', text: /^line 3$/ })).toBeDefined()
  await ui.unmount()
})

test('the bin asks before deleting an untracked file, on every surface', async ($, on) => {
  const commands: string[][] = []
  on('command.register', () => ({ value: { command: 'git' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.every', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    const argv = [...e.argv]
    commands.push(argv)
    if (argv.includes('rev-parse')) return ran('/repo\n')
    if (argv.includes('status')) return ran(STATUS)
    return ran('')
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    commands.length = 0
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'restore:untracked:docs/new.md' })
    expect(commands.some(argv => argv.includes('clean'))).toBe(false)
    expect(await ui.find({ key: 'confirm:untracked:docs/new.md' })).toBeDefined()
    await ui.press({ key: 'cancel:untracked:docs/new.md' })
    expect(commands.some(argv => argv.includes('clean'))).toBe(false)
    await ui.unmount()
  }
})

test('sections collapse, and line numbers pick a range to add to the prompt', async ($, on) => {
  const filled: string[] = []
  on('command.register', () => ({ value: { command: 'git' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.every', () => ({ value: undefined }))
  on('prompt.fill', (_, e) => {
    filled.push(e.text)
    return { isFilled: true }
  })
  on('process.run', (_, e) => {
    const argv = [...e.argv]
    if (argv.includes('rev-parse')) return ran('/repo\n')
    if (argv.includes('status')) return ran(STATUS)
    if (argv.includes('diff') && !argv.includes('--numstat')) return ran(DIFF)
    return ran('')
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ key: 'open:staged:lib/staged.ts' })).toBeDefined()
    await ui.press({ key: 'section:staged' })
    expect(await ui.find({ key: 'open:staged:lib/staged.ts' })).toBeUndefined()
    await ui.press({ key: 'section:staged' })
    expect(await ui.find({ key: 'open:staged:lib/staged.ts' })).toBeDefined()

    await ui.press({ key: 'open:unstaged:lib/changed.ts' })
    await ui.press({ key: 'num:l:0:0' })
    await ui.press({ key: 'num:l:0:2' })
    await ui.press({ key: 'picked-add' })
    expect(filled[filled.length - 1]).toContain('-old\n+new')
    await ui.press({ key: 'picked-clear' })
    expect(await ui.find({ key: 'picked-add' })).toBeUndefined()
    await ui.press({ key: 'open:unstaged:lib/changed.ts' })
    await ui.unmount()
  }
})

test('the whole row is one button: icon area and status label open the file', async ($, on) => {
  on('command.register', () => ({ value: { command: 'git' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.every', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    const argv = [...e.argv]
    if (argv.includes('rev-parse')) return ran('/repo\n')
    if (argv.includes('status')) return ran(STATUS)
    if (argv.includes('diff') && !argv.includes('--numstat')) return ran(DIFF)
    return ran('')
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // No separate icon button: the row's button lies over the icon.
  expect(await ui.find({ key: 'icon:open:unstaged:lib/changed.ts' })).toBeUndefined()
  await ui.press({ key: 'open:untracked:docs/new.md' })
  expect(await ui.find({ key: 'mention:untracked:docs/new.md' })).toBeDefined()
  await ui.unmount()
})

test('long sections draw one page of 25 at a time, with Previous and Next', async ($, on) => {
  const many = Array.from({ length: 60 }, (_, index) => `? new/file-${String(index).padStart(2, '0')}.ts`).join('\0') + '\0'
  on('command.register', () => ({ value: { command: 'git' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.every', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    const argv = [...e.argv]
    if (argv.includes('rev-parse')) return ran('/repo\n')
    if (argv.includes('status')) return ran(`# branch.head main\0${many}`)
    return ran('')
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'open:untracked:new/file-24.ts' })).toBeDefined()
  expect(await ui.find({ key: 'open:untracked:new/file-25.ts' })).toBeUndefined()
  expect(await ui.find({ key: 'prev:untracked' })).toBeUndefined()
  await ui.press({ key: 'next:untracked' })
  expect(await ui.find({ key: 'open:untracked:new/file-25.ts' })).toBeDefined()
  expect(await ui.find({ key: 'open:untracked:new/file-24.ts' })).toBeUndefined()
  await ui.press({ key: 'next:untracked' })
  expect(await ui.find({ key: 'open:untracked:new/file-59.ts' })).toBeDefined()
  expect(await ui.find({ key: 'next:untracked' })).toBeUndefined()
  await ui.press({ key: 'prev:untracked' })
  expect(await ui.find({ key: 'open:untracked:new/file-25.ts' })).toBeDefined()
  await ui.unmount()
})


test('Open file is a link to the file, and staging the open file stages it', async ($, on) => {
  const commands: string[][] = []
  on('command.register', () => ({ value: { command: 'git' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.every', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    const argv = [...e.argv]
    commands.push(argv)
    if (argv.includes('rev-parse')) return ran('/repo\n')
    if (argv.includes('status')) return ran(STATUS)
    if (argv.includes('diff') && !argv.includes('--numstat')) return ran(DIFF)
    return ran('')
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const tree = JSON.stringify(await ui.drawn())
  expect(tree).toContain('](file:///repo/lib/changed.ts')
  await ui.press({ key: 'open:unstaged:lib/changed.ts' })
  expect(await ui.find({ key: 'ask:0' })).toBeDefined()
  await ui.press({ key: 'stage:unstaged:lib/changed.ts' })
  // What opens next is covered by its own test, with a git status that moves.
  expect(commands.some(argv => argv.join(' ') === 'git add -A -- lib/changed.ts')).toBe(true)
  await ui.unmount()
})

test('icon tooltips use the hover form the app can float: no scope, inside a keyed Box', async ($, on) => {
  on('command.register', () => ({ value: { command: 'git' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.every', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    const argv = [...e.argv]
    if (argv.includes('rev-parse')) return ran('/repo\n')
    if (argv.includes('status')) return ran(STATUS)
    return ran('')
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  type Node = { type?: string; props?: Record<string, unknown>; hover?: Record<string, unknown>; children?: unknown[] }
  const tips: Array<{ text: string; parentKey: unknown; hover: unknown }> = []
  function walk(node: unknown, parentKey: unknown): void {
    if (node == null || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(child => walk(child, parentKey))
    const element = node as Node
    const key = element.type === 'Box' && element.props?.key ? element.props.key : parentKey
    if (element.type === 'Box' && element.props?.display === 'none' && element.props?.position === 'absolute') {
      const text = JSON.stringify(element.children ?? [])
      tips.push({ text, parentKey, hover: element.hover })
    }
    for (const child of element.children ?? []) walk(child, key)
  }
  walk(await ui.drawn(), undefined)
  const stageTip = tips.find(tip => tip.text.includes('"Stage"'))
  expect(stageTip).toBeDefined()
  expect(stageTip?.hover).toEqual({ display: 'flex' })
  expect(String(stageTip?.parentKey)).toContain('tipwrap:stage:')
  await ui.unmount()
})

test('commit what is staged from the message field, then publish the branch', async ($, on) => {
  const commands: string[][] = []
  const toasts: string[] = []
  let committedOnce = false
  on('command.register', () => ({ value: { command: 'git' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.every', () => ({ value: undefined }))
  on('ui.toast', (_, e) => {
    toasts.push(String((e as { text?: unknown }).text ?? ''))
    return { value: undefined }
  })
  on('process.run', (_, e) => {
    const argv = [...e.argv]
    commands.push(argv)
    if (argv.includes('rev-parse')) return ran('/repo\n')
    if (argv.includes('status')) return ran(STATUS.replace('# branch.upstream origin/feature/x\0', '').replace('# branch.ab +2 -1\0', ''))
    if (argv.includes('commit')) {
      committedOnce = true
      return ran('[feature/x abc1234] Add the thing\n 1 file changed\n')
    }
    // Nothing to push until a commit is made.
    if (argv.includes('rev-list')) return ran(committedOnce ? '1\n' : '0\n')
    return ran('')
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  expect(await ui.find({ type: 'Text', text: /^Branch$/ })).toBeDefined()
  // No commits that origin lacks: no Push, even though the branch has no upstream.
  expect(await ui.find({ key: 'push' })).toBeUndefined()
  await ui.input({ key: 'commit-message:0', text: 'Add the thing', kind: 'change' })
  await ui.press({ key: 'commit' })
  expect(commands.some(argv => argv.join(' ') === 'git commit -m Add the thing')).toBe(true)
  // The field is drawn afresh, empty, after a commit.
  expect(await ui.find({ key: 'commit-message:1' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /Committed abc1234/ }))?.text).toContain('Add the thing')
  // Typing the next message clears the confirmation.
  await ui.input({ key: 'commit-message:1', text: 'N', kind: 'change' })
  expect(await ui.find({ type: 'Text', text: /Committed abc1234/ })).toBeUndefined()

  await ui.press({ key: 'push' })
  expect(commands.some(argv => argv.join(' ') === 'git push -u origin HEAD')).toBe(true)
  expect((await ui.find({ type: 'Text', text: /Pushed 1 commit to origin\/feature\/x/ }))?.text).toContain('new branch on origin')
  await ui.unmount()
})

test('an empty message or nothing staged commits nothing', async ($, on) => {
  const commands: string[][] = []
  on('command.register', () => ({ value: { command: 'git' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.every', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    const argv = [...e.argv]
    commands.push(argv)
    if (argv.includes('rev-parse')) return ran('/repo\n')
    if (argv.includes('status')) return ran(STATUS)
    return ran('')
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'commit' })
  expect(commands.some(argv => argv.includes('commit'))).toBe(false)
  await ui.unmount()
})

test('staging the open file opens the first file in Changes, then the first untracked one', async ($, on) => {
  let staged: string[] = []
  const changes = ['lib/a.ts', 'lib/b.ts']
  function statusText() {
    const rows = ['# branch.head main']
    for (const path of staged) rows.push(`1 M. N... 100644 100644 100644 aaa bbb ${path}`)
    for (const path of changes.filter(path => !staged.includes(path))) rows.push(`1 .M N... 100644 100644 100644 aaa bbb ${path}`)
    if (!staged.includes('docs/new.md')) rows.push('? docs/new.md')
    return rows.join('\0') + '\0'
  }
  on('command.register', () => ({ value: { command: 'git' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('clock.every', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    const argv = [...e.argv]
    if (argv.includes('rev-parse')) return ran('/repo\n')
    if (argv.includes('status')) return ran(statusText())
    if (argv[1] === 'add') staged = [...staged, argv[argv.length - 1] ?? '']
    if (argv.includes('diff') && !argv.includes('--numstat')) return ran(DIFF)
    return ran('')
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  await ui.press({ key: 'open:unstaged:lib/a.ts' })
  expect(await ui.find({ key: 'mention:unstaged:lib/a.ts' })).toBeDefined()
  await ui.press({ key: 'stage:unstaged:lib/a.ts' })
  expect(await ui.find({ key: 'mention:unstaged:lib/b.ts' })).toBeDefined()

  // The bar at the end of the open diff stages it too, and moves on.
  expect(await ui.find({ key: 'top:unstaged:lib/b.ts' })).toBeDefined()
  await ui.press({ key: 'end-stage:unstaged:lib/b.ts' })
  expect(await ui.find({ key: 'mention:untracked:docs/new.md' })).toBeDefined()

  // Staging a file that is not open opens nothing.
  await ui.press({ key: 'open:untracked:docs/new.md' })
  staged = []
  await ui.press({ key: 'refresh' })
  await ui.press({ key: 'stage:unstaged:lib/a.ts' })
  expect(await ui.find({ key: 'mention:unstaged:lib/b.ts' })).toBeUndefined()
  await ui.unmount()
})

test('highlights Prisma blocks, fields, types, attributes and enum values', async () => {
  const state = newHighlightState()
  const header = highlightLine('model Post {', 'prisma/schema.prisma', state)
  expect(kindOf(header, 'model')).toBe('storage')
  expect(kindOf(header, 'Post')).toBe('type')

  const id = highlightLine('  id        String               @id @default(cuid())', 'prisma/schema.prisma', state)
  expect(kindOf(id, 'id')).toBe('property')
  expect(kindOf(id, 'String')).toBe('type')
  expect(kindOf(id, '@id')).toBe('function')
  expect(kindOf(id, '@default')).toBe('function')
  expect(kindOf(id, 'cuid')).toBe('function')

  const relation = highlightLine('  user      User                 @relation(fields: [userId], references: [id], onDelete: Cascade)', 'prisma/schema.prisma', state)
  expect(kindOf(relation, 'User')).toBe('type')
  expect(kindOf(relation, 'userId')).toBe('variable')
  expect(kindOf(relation, 'Cascade')).toBe('constant')

  const optional = highlightLine('  summary   String? // shown in previews', 'prisma/schema.prisma', state)
  expect(kindOf(optional, 'String')).toBe('type')
  expect(optional[optional.length - 1]?.kind).toBe('comment')

  const sized = highlightLine('  title              String?     @db.VarChar(200)', 'prisma/schema.prisma', state)
  expect(kindOf(sized, '@db.VarChar')).toBe('function')
  expect(kindOf(sized, '200')).toBe('number')

  highlightLine('}', 'prisma/schema.prisma', state)
  highlightLine('enum Role {', 'prisma/schema.prisma', state)
  expect(kindOf(highlightLine('  ADMIN', 'prisma/schema.prisma', state), 'ADMIN')).toBe('constant')
  highlightLine('}', 'prisma/schema.prisma', state)

  highlightLine('datasource db {', 'prisma/schema.prisma', state)
  const url = highlightLine('  url      = env("DATABASE_URL")', 'prisma/schema.prisma', state)
  expect(kindOf(url, 'url')).toBe('property')
  expect(kindOf(url, 'env')).toBe('function')
  expect(kindOf(url, '"DATABASE_URL"')).toBe('string')
})
