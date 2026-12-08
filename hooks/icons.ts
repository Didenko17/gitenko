/**
 * One icon set, one style: 24-unit line icons, 1.75 stroke, round joins, in
 * the manner of Lucide. Drawn as SVG on the desktop; other surfaces get the
 * text glyph beside each.
 */

const ICON_GREY = '#a0a4ab'

/**
 * Kept short on purpose: the app counts every character of an Svg's markup
 * toward a pane's 100,000-character limit, and each row draws several icons.
 */
function lineIcon(paths: string, color = ICON_GREY): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round">${paths}</svg>`
}

export type ActionIcon =
  | 'stage'
  | 'unstage'
  | 'discard'
  | 'delete'
  | 'open'
  | 'mention'
  | 'prompt'
  | 'refresh'
  | 'chevronRight'
  | 'chevronDown'
  | 'close'
  | 'branch'

export const ACTION_SVG: Record<ActionIcon, string> = {
  stage: lineIcon('<rect x="4" y="4" width="16" height="16" rx="4"/>'),
  unstage: lineIcon('<rect x="4" y="4" width="16" height="16" rx="4"/><path d="m8.5 12 2.5 2.5 4.5-5"/>'),
  discard: lineIcon('<path d="M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'),
  delete: lineIcon('<path d="M4 7h16m-2 0v12a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V7m3 0V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2m-5 4v6m4-6v6"/>'),
  open: lineIcon('<path d="M14 4h6v6m-10 4L20 4m-2 10v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>'),
  mention: lineIcon('<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/>'),
  prompt: lineIcon('<path d="M20 15a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2zM12 8v6m-3-3h6"/>'),
  refresh: lineIcon('<path d="M3 12a9 9 0 0 1 15.3-6.4L21 8m0-5v5h-5m5 4a9 9 0 0 1-15.3 6.4L3 16m5 0H3v5"/>'),
  chevronRight: lineIcon('<path d="m9 6 6 6-6 6"/>'),
  close: lineIcon('<path d="M18 6 6 18M6 6l12 12"/>'),
  branch: lineIcon('<circle cx="6" cy="18" r="2.5"/><circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="6" r="2.5"/><path d="M6 8.5v7M18 8.5a6 6 0 0 1-6 6H8.5"/>'),
  chevronDown: lineIcon('<path d="m6 9 6 6 6-6"/>'),
}

export const ACTION_GLYPH: Record<ActionIcon, string> = {
  stage: '☐',
  unstage: '☑',
  discard: '↩',
  delete: '✕',
  open: '↗',
  mention: '@',
  prompt: '+',
  refresh: '↻',
  chevronRight: '›',
  chevronDown: '⌄',
  close: '✕',
  branch: '\u2442',
}

function textIcon(text: string, color: string, size: number): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><text x="12" y="12" dy=".35em" text-anchor="middle" font-family="Menlo,monospace" font-weight="700" font-size="${size}" fill="${color}">${text}</text></svg>`
}

function reactIcon(color: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.5"><ellipse id="o" cx="12" cy="12" rx="10" ry="4"/><use href="#o" transform="rotate(60 12 12)"/><use href="#o" transform="rotate(120 12 12)"/><circle cx="12" cy="12" r="2" fill="${color}"/></svg>`
}

export type FileTypeIcon = { svg: string; glyph: string; color: string }

/** The file-type icon: SVG for the desktop and a text glyph for other surfaces, the same size for every type. */
export function fileTypeIcon(path: string): FileTypeIcon {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : ''
  const isTest = /\.(test|spec)\.[cm]?[jt]sx?$/.test(name)
  const testColor = '#E37933'
  if (['ts', 'mts', 'cts'].includes(extension)) {
    const color = isTest ? testColor : '#4D9DE0'
    return { svg: textIcon('TS', color, 18), glyph: 'TS', color }
  }
  if (extension === 'tsx' || extension === 'jsx') {
    const color = isTest ? testColor : '#4EC9B0'
    return { svg: reactIcon(color), glyph: '⚛', color }
  }
  if (['js', 'mjs', 'cjs'].includes(extension)) return { svg: textIcon('JS', '#CBCB41', 18), glyph: 'JS', color: '#CBCB41' }
  if (['css', 'scss', 'less'].includes(extension)) return { svg: textIcon('#', '#E44D8A', 21), glyph: '#', color: '#E44D8A' }
  if (['md', 'mdx'].includes(extension)) return { svg: textIcon('M↓', '#519ABA', 13), glyph: 'M↓', color: '#519ABA' }
  if (['json', 'jsonc'].includes(extension)) return { svg: textIcon('{}', '#CBCB41', 16), glyph: '{}', color: '#CBCB41' }
  if (['yml', 'yaml'].includes(extension)) return { svg: textIcon('!', '#A074C4', 21), glyph: '!', color: '#A074C4' }
  if (extension === 'sql') return { svg: textIcon('SQL', '#DAD8D8', 10), glyph: 'SQ', color: '#DAD8D8' }
  if (extension === 'prisma') {
    return { svg: lineIcon('<path d="M12 3 5 18l7 3 7-3z"/><path d="M12 3v18"/>', '#4EC9B0'), glyph: '◭', color: '#4EC9B0' }
  }
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico'].includes(extension)) {
    return {
      svg: lineIcon('<rect x="4" y="4" width="16" height="16" rx="3"/><circle cx="9.5" cy="9.5" r="1.5"/><path d="m20 15-4-4-8 9"/>', '#4EC9B0'),
      glyph: '▣',
      color: '#4EC9B0',
    }
  }
  if (name.startsWith('.env')) return { svg: textIcon('ENV', '#CBCB41', 10), glyph: '⚙', color: '#CBCB41' }
  if (['sh', 'bash', 'zsh'].includes(extension)) return { svg: textIcon('$', '#89E051', 20), glyph: '$', color: '#89E051' }
  return {
    svg: lineIcon('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>'),
    glyph: '•',
    color: ICON_GREY,
  }
}
