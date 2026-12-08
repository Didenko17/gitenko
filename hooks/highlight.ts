/**
 * A line-by-line highlighter for reading diffs: TypeScript/TSX/JS, CSS, YAML,
 * JSON and shell. Not a parser, but it keeps the state a reader needs across
 * lines (block comments, template strings, JSX nesting, CSS blocks).
 * Colours follow VS Code's Dark+ theme.
 */

export type TokenKind =
  | 'plain'
  | 'control'
  | 'storage'
  | 'literal'
  | 'string'
  | 'number'
  | 'comment'
  | 'function'
  | 'type'
  | 'variable'
  | 'property'
  | 'constant'
  | 'tag'
  | 'component'
  | 'attribute'
  | 'regexp'
  | 'selector'
  | 'punctuation'

export type Token = { text: string; kind: TokenKind }

type Mode =
  | { kind: 'code' }
  | { kind: 'template' }
  | { kind: 'templateExpr'; braces: number }
  | { kind: 'jsxTag' }
  | { kind: 'jsxText' }
  | { kind: 'jsxExpr'; braces: number }

export type HighlightState = {
  inBlockComment: boolean
  /** A stack of what we are inside; the top is the current mode. */
  modes: Mode[]
  /** CSS block depth. */
  cssDepth: number
  /** The last significant token, to tell JSX from a comparison or a generic. */
  previous: string
  /** Between `import` and `from`: the names brought in are declarations. */
  inImport: boolean
  /** The Prisma block a line sits in, from its opening `{` to its `}`. */
  prismaBlock: PrismaBlock | null
}

type PrismaBlock = 'model' | 'enum' | 'config'

export function newHighlightState(): HighlightState {
  return { inBlockComment: false, modes: [{ kind: 'code' }], cssDepth: 0, previous: '', inImport: false, prismaBlock: null }
}

export type Language = 'script' | 'jsx' | 'css' | 'json' | 'yaml' | 'shell' | 'prisma' | 'plain'

export function languageFor(path: string): Language {
  const lower = path.toLowerCase()
  const name = lower.slice(lower.lastIndexOf('/') + 1)
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : ''
  if (extension === 'tsx' || extension === 'jsx') return 'jsx'
  if (['ts', 'js', 'mjs', 'cjs', 'mts', 'cts'].includes(extension)) return 'script'
  if (['css', 'scss', 'less'].includes(extension)) return 'css'
  if (['json', 'jsonc'].includes(extension)) return 'json'
  if (['yml', 'yaml'].includes(extension)) return 'yaml'
  if (['sh', 'bash', 'zsh'].includes(extension) || name.startsWith('.env')) return 'shell'
  if (extension === 'prisma') return 'prisma'
  return 'plain'
}

const CONTROL = new Set(
  (
    'import export from as default return if else for while do switch case break continue throw try catch ' +
    'finally await yield new delete in of typeof instanceof with debugger'
  ).split(' '),
)
const STORAGE = new Set(
  (
    'const let var function class interface type enum extends implements public private protected readonly ' +
    'static abstract declare namespace module keyof satisfies async get set infer is asserts unique override'
  ).split(' '),
)
const LITERALS = new Set('true false null undefined this super void NaN Infinity'.split(' '))
const PRIMITIVE_TYPES = new Set('string number boolean any unknown never object bigint symbol'.split(' '))

export function highlightLine(line: string, path: string, state: HighlightState): Token[] {
  const language = languageFor(path)
  switch (language) {
    case 'script':
    case 'jsx':
      return scriptLine(line, state, language === 'jsx')
    case 'css':
      return cssLine(line, state)
    case 'yaml':
      return yamlLine(line)
    case 'json':
      return jsonLine(line)
    case 'shell':
      return shellLine(line)
    case 'prisma':
      return prismaLine(line, state)
    default:
      return [{ text: line, kind: 'plain' }]
  }
}

// ---------------------------------------------------------------- script

function top(state: HighlightState): Mode {
  return state.modes[state.modes.length - 1] ?? { kind: 'code' }
}

function scriptLine(line: string, state: HighlightState, allowJsx: boolean): Token[] {
  const tokens: Token[] = []
  let rest = line

  while (rest.length > 0) {
    if (state.inBlockComment) {
      const end = rest.indexOf('*/')
      if (end < 0) {
        push(tokens, rest, 'comment')
        return tokens
      }
      push(tokens, rest.slice(0, end + 2), 'comment')
      rest = rest.slice(end + 2)
      state.inBlockComment = false
      continue
    }

    const mode = top(state)

    if (mode.kind === 'template') {
      const match = /^(?:[^`$\\]|\\.|\$(?!\{))+/.exec(rest)
      if (match) {
        push(tokens, match[0], 'string')
        rest = rest.slice(match[0].length)
        continue
      }
      if (rest.startsWith('`')) {
        push(tokens, '`', 'string')
        state.modes.pop()
        state.previous = 'string'
        rest = rest.slice(1)
        continue
      }
      if (rest.startsWith('${')) {
        push(tokens, '${', 'storage')
        state.modes.push({ kind: 'templateExpr', braces: 0 })
        state.previous = '('
        rest = rest.slice(2)
        continue
      }
      push(tokens, rest[0] ?? '', 'string')
      rest = rest.slice(1)
      continue
    }

    if (mode.kind === 'jsxText') {
      const text = /^[^<{]+/.exec(rest)
      if (text) {
        push(tokens, text[0], 'plain')
        rest = rest.slice(text[0].length)
        continue
      }
      if (rest.startsWith('{')) {
        push(tokens, '{', 'storage')
        state.modes.push({ kind: 'jsxExpr', braces: 0 })
        state.previous = '('
        rest = rest.slice(1)
        continue
      }
      // '<': a child tag or the closing tag; handled below as code.
    }

    if (mode.kind === 'jsxTag') {
      const space = /^\s+/.exec(rest)
      if (space) {
        push(tokens, space[0], 'plain')
        rest = rest.slice(space[0].length)
        continue
      }
      if (rest.startsWith('/>')) {
        push(tokens, '/>', 'punctuation')
        state.modes.pop()
        state.previous = ')'
        rest = rest.slice(2)
        continue
      }
      if (rest.startsWith('>')) {
        push(tokens, '>', 'punctuation')
        state.modes.pop()
        state.modes.push({ kind: 'jsxText' })
        rest = rest.slice(1)
        continue
      }
      const attribute = /^[A-Za-z_][\w-]*/.exec(rest)
      if (attribute) {
        push(tokens, attribute[0], 'attribute')
        rest = rest.slice(attribute[0].length)
        continue
      }
      if (rest.startsWith('{')) {
        push(tokens, '{', 'storage')
        state.modes.push({ kind: 'jsxExpr', braces: 0 })
        state.previous = '('
        rest = rest.slice(1)
        continue
      }
      const quoted = /^"[^"]*"?|^'[^']*'?/.exec(rest)
      if (quoted) {
        push(tokens, quoted[0], 'string')
        rest = rest.slice(quoted[0].length)
        continue
      }
      push(tokens, rest[0] ?? '', 'punctuation')
      rest = rest.slice(1)
      continue
    }

    // code, templateExpr, jsxExpr, and '<' in jsxText
    const space = /^\s+/.exec(rest)
    if (space) {
      push(tokens, space[0], 'plain')
      rest = rest.slice(space[0].length)
      continue
    }
    if (rest.startsWith('//')) {
      push(tokens, rest, 'comment')
      return tokens
    }
    if (rest.startsWith('/*')) {
      state.inBlockComment = true
      continue
    }

    if (mode.kind === 'templateExpr' || mode.kind === 'jsxExpr') {
      if (rest.startsWith('{')) {
        mode.braces += 1
      } else if (rest.startsWith('}')) {
        if (mode.braces === 0) {
          push(tokens, '}', 'storage')
          state.modes.pop()
          state.previous = ')'
          rest = rest.slice(1)
          continue
        }
        mode.braces -= 1
      }
    }

    // JSX: a closing tag, or an opening tag where an expression can start.
    if (allowJsx && rest.startsWith('<')) {
      const closing = /^<\/\s*([A-Za-z][\w.:-]*)?\s*>/.exec(rest)
      if (closing && (mode.kind === 'jsxText' || isExpressionStart(state.previous))) {
        const name = closing[1] ?? ''
        push(tokens, '</', 'punctuation')
        if (name) push(tokens, name, tagKind(name))
        push(tokens, rest.slice(2 + name.length, closing[0].length), 'punctuation')
        if (mode.kind === 'jsxText') state.modes.pop()
        state.previous = ')'
        rest = rest.slice(closing[0].length)
        continue
      }
      const opening = /^<([A-Za-z][\w.:-]*)?/.exec(rest)
      if (opening && (mode.kind === 'jsxText' || isExpressionStart(state.previous))) {
        const name = opening[1] ?? ''
        push(tokens, '<', 'punctuation')
        if (name) push(tokens, name, tagKind(name))
        if (!name && rest.startsWith('<>')) {
          // A fragment opens straight into children.
          push(tokens, '>', 'punctuation')
          state.modes.push({ kind: 'jsxText' })
          rest = rest.slice(2)
          continue
        }
        state.modes.push({ kind: 'jsxTag' })
        rest = rest.slice(1 + name.length)
        continue
      }
    }

    const quote = rest[0]
    if (quote === '`') {
      push(tokens, '`', 'string')
      state.modes.push({ kind: 'template' })
      rest = rest.slice(1)
      continue
    }
    if (quote === '"' || quote === "'") {
      let end = 1
      while (end < rest.length && rest[end] !== quote) end += rest[end] === '\\' ? 2 : 1
      push(tokens, rest.slice(0, end + 1), 'string')
      state.previous = 'string'
      // The module name ends an import, with or without `from`.
      state.inImport = false
      rest = rest.slice(end + 1)
      continue
    }
    if (quote === '/' && isExpressionStart(state.previous)) {
      const regexp = /^\/(?:[^/\\\n[]|\\.|\[(?:[^\]\\]|\\.)*\])+\/[dgimsuyv]*/.exec(rest)
      if (regexp) {
        push(tokens, regexp[0], 'regexp')
        state.previous = 'string'
        rest = rest.slice(regexp[0].length)
        continue
      }
    }
    const number = /^(?:0[xXbBoO][\da-fA-F_]+n?|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?n?|\.\d+)/.exec(rest)
    if (number) {
      push(tokens, number[0], 'number')
      state.previous = 'number'
      rest = rest.slice(number[0].length)
      continue
    }
    const word = /^[A-Za-z_$][\w$]*/.exec(rest)
    if (word) {
      const text = word[0]
      const after = rest.slice(text.length)
      if (text === 'import' && mode.kind === 'code' && state.previous !== '.') state.inImport = true
      if (text === 'from' || text === 'require') {
        state.inImport = false
      }
      const kind = state.inImport && !CONTROL.has(text) && !STORAGE.has(text) ? 'variable' : wordKind(text, after, state.previous)
      push(tokens, text, kind)
      state.previous = CONTROL.has(text) || STORAGE.has(text) ? text : 'word'
      rest = after
      continue
    }
    if (rest.startsWith('@')) {
      const decorator = /^@[\w$.]+/.exec(rest)?.[0] ?? '@'
      push(tokens, decorator, 'function')
      rest = rest.slice(decorator.length)
      continue
    }
    const operator = /^(?:=>|\?\.|\?\?=?|\.\.\.|[=!]==?|[<>]=?|&&=?|\|\|=?|[-+*/%&|^~!?:;,.(){}[\]=])/.exec(rest)?.[0] ?? rest[0] ?? ''
    push(tokens, operator, 'plain')
    state.previous = operator
    rest = rest.slice(operator.length)
  }
  return tokens
}

/** After these, `<` opens JSX and `/` opens a regexp. */
function isExpressionStart(previous: string): boolean {
  if (previous === '') return true
  if (previous === 'word' || previous === 'string' || previous === 'number' || previous === ')' || previous === ']') {
    return false
  }
  if (previous === '}') return false
  return true
}

function tagKind(name: string): TokenKind {
  return /^[A-Z]/.test(name) || name.includes('.') ? 'component' : 'tag'
}

function wordKind(word: string, after: string, previous: string): TokenKind {
  if (previous === '.' || previous === '?.') {
    return /^\s*(?:<[^>]*>)?\s*\(/.test(after) ? 'function' : 'property'
  }
  if (CONTROL.has(word)) return 'control'
  if (STORAGE.has(word)) return 'storage'
  if (LITERALS.has(word)) return 'literal'
  if (previous === 'function') return 'function'
  if (previous === 'class' || previous === 'interface' || previous === 'type' || previous === 'enum') return 'type'
  if (previous === 'extends' || previous === 'implements' || previous === 'new') return /^[A-Z]/.test(word) ? 'type' : 'function'
  if (/^\s*(?:<[^>]*>)?\s*\(/.test(after)) return 'function'
  // `name = (...) =>`, `name = async (...) =>`, `name = useCallback(` read as a function name.
  if ((previous === 'const' || previous === 'let' || previous === 'var') && /^\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/.test(after)) {
    return 'function'
  }
  if (PRIMITIVE_TYPES.has(word) && (previous === ':' || previous === '<' || previous === '|' || previous === '&' || previous === ',')) {
    return 'type'
  }
  if (/^[A-Z][A-Z0-9_]+$/.test(word) && word.length > 1) return 'constant'
  if (/^[A-Z]/.test(word)) return 'type'
  // An object key reads as plain text, a declared name as a declaration.
  if (previous === 'const' || previous === 'let' || previous === 'var') return 'variable'
  return 'plain'
}

// ---------------------------------------------------------------- css

function cssLine(line: string, state: HighlightState): Token[] {
  const tokens: Token[] = []
  let rest = line
  let inValue = false
  let sawProperty = false

  while (rest.length > 0) {
    if (state.inBlockComment) {
      const end = rest.indexOf('*/')
      if (end < 0) {
        push(tokens, rest, 'comment')
        return tokens
      }
      push(tokens, rest.slice(0, end + 2), 'comment')
      rest = rest.slice(end + 2)
      state.inBlockComment = false
      continue
    }
    if (rest.startsWith('/*')) {
      state.inBlockComment = true
      continue
    }
    const space = /^\s+/.exec(rest)
    if (space) {
      push(tokens, space[0], 'plain')
      rest = rest.slice(space[0].length)
      continue
    }
    if (rest.startsWith('{')) {
      push(tokens, '{', 'plain')
      state.cssDepth += 1
      inValue = false
      sawProperty = false
      rest = rest.slice(1)
      continue
    }
    if (rest.startsWith('}')) {
      push(tokens, '}', 'plain')
      state.cssDepth = Math.max(0, state.cssDepth - 1)
      inValue = false
      sawProperty = false
      rest = rest.slice(1)
      continue
    }
    if (rest.startsWith(';')) {
      push(tokens, ';', 'plain')
      inValue = false
      sawProperty = false
      rest = rest.slice(1)
      continue
    }
    if (rest.startsWith('@')) {
      const atRule = /^@[\w-]+/.exec(rest)?.[0] ?? '@'
      push(tokens, atRule, 'control')
      rest = rest.slice(atRule.length)
      continue
    }
    const quote = rest[0]
    if (quote === '"' || quote === "'") {
      let end = 1
      while (end < rest.length && rest[end] !== quote) end += rest[end] === '\\' ? 2 : 1
      push(tokens, rest.slice(0, end + 1), 'string')
      rest = rest.slice(end + 1)
      continue
    }

    // A declaration is a line in a block that reads `name: value` and opens no block.
    const isDeclaration = state.cssDepth > 0 && !line.includes('{') && /^\s*[-\w]+\s*:/.test(line)

    if (isDeclaration && !inValue) {
      const property = /^[-\w]+/.exec(rest)
      if (property && !sawProperty) {
        push(tokens, property[0], 'property')
        sawProperty = true
        rest = rest.slice(property[0].length)
        continue
      }
      if (rest.startsWith(':')) {
        push(tokens, ':', 'plain')
        inValue = true
        rest = rest.slice(1)
        continue
      }
    }

    if (inValue) {
      const hex = /^#[\da-fA-F]{3,8}\b/.exec(rest)
      if (hex) {
        push(tokens, hex[0], 'string')
        rest = rest.slice(hex[0].length)
        continue
      }
      const number = /^-?(?:\d+\.?\d*|\.\d+)(?:%|[a-zA-Z]+)?/.exec(rest)
      if (number) {
        push(tokens, number[0], 'number')
        rest = rest.slice(number[0].length)
        continue
      }
      const custom = /^--[\w-]+/.exec(rest)
      if (custom) {
        push(tokens, custom[0], 'variable')
        rest = rest.slice(custom[0].length)
        continue
      }
      const word = /^[-\w]+/.exec(rest)
      if (word) {
        const isCall = rest.slice(word[0].length).startsWith('(')
        push(tokens, word[0], isCall ? 'function' : word[0] === '!important' ? 'control' : 'string')
        rest = rest.slice(word[0].length)
        continue
      }
      if (rest.startsWith('!important')) {
        push(tokens, '!important', 'control')
        rest = rest.slice(10)
        continue
      }
      push(tokens, rest[0] ?? '', 'plain')
      rest = rest.slice(1)
      continue
    }

    // Selectors: .class, #id, element, :pseudo, ::pseudo, [attr]
    const selector = /^(?:\.[-\w]+|#[-\w]+|::?[-\w]+(?:\([^)]*\))?|\[[^\]]*\]|[-\w]+|&|\*)/.exec(rest)
    if (selector) {
      const text = selector[0]
      const kind: TokenKind = text.startsWith('.') || text.startsWith('#') || text === '&' ? 'selector' : text.startsWith(':') ? 'function' : text.startsWith('[') ? 'attribute' : 'tag'
      push(tokens, text, kind)
      rest = rest.slice(text.length)
      continue
    }
    push(tokens, rest[0] ?? '', 'plain')
    rest = rest.slice(1)
  }
  return tokens
}

// ---------------------------------------------------------------- prisma

const PRISMA_BLOCKS = new Set(['model', 'enum', 'type', 'view', 'generator', 'datasource'])

/**
 * Prisma schema lines. Block headers (`model User {`), then per block: a field
 * name, its type and `@attributes` in a model; values in an enum; `key = value`
 * settings in a generator or datasource.
 */
function prismaLine(line: string, state: HighlightState): Token[] {
  const tokens: Token[] = []
  const comment = /\/\/.*$/.exec(line)
  const body = comment ? line.slice(0, comment.index) : line

  const header = /^(\s*)([a-z]+)(\s+)([A-Za-z_]\w*)(\s*)(\{?)(.*)$/.exec(body)
  if (state.prismaBlock === null && header && PRISMA_BLOCKS.has(header[2] ?? '')) {
    const keyword = header[2] ?? ''
    push(tokens, header[1] ?? '', 'plain')
    push(tokens, keyword, 'storage')
    push(tokens, header[3] ?? '', 'plain')
    push(tokens, header[4] ?? '', keyword === 'generator' || keyword === 'datasource' ? 'variable' : 'type')
    push(tokens, `${header[5] ?? ''}${header[6] ?? ''}${header[7] ?? ''}`, 'plain')
    if (header[6]) state.prismaBlock = keyword === 'enum' ? 'enum' : keyword === 'generator' || keyword === 'datasource' ? 'config' : 'model'
  } else if (/^\s*\}\s*$/.test(body)) {
    push(tokens, body, 'plain')
    state.prismaBlock = null
  } else if (state.prismaBlock === 'model') {
    prismaFieldLine(body, tokens)
  } else if (state.prismaBlock === 'enum') {
    const value = /^(\s*)([A-Za-z_]\w*)(.*)$/.exec(body)
    if (value && !(value[2] ?? '').startsWith('@')) {
      push(tokens, value[1] ?? '', 'plain')
      push(tokens, value[2] ?? '', 'constant')
      prismaRest(value[3] ?? '', tokens)
    } else prismaRest(body, tokens)
  } else if (state.prismaBlock === 'config') {
    const setting = /^(\s*)([A-Za-z_]\w*)(\s*=\s*)(.*)$/.exec(body)
    if (setting) {
      push(tokens, setting[1] ?? '', 'plain')
      push(tokens, setting[2] ?? '', 'property')
      push(tokens, setting[3] ?? '', 'plain')
      prismaRest(setting[4] ?? '', tokens)
    } else prismaRest(body, tokens)
  } else {
    prismaRest(body, tokens)
  }
  if (comment) push(tokens, comment[0], 'comment')
  return tokens
}

/** `name Type? @attr(...)` inside a model, type or view. */
function prismaFieldLine(body: string, tokens: Token[]): void {
  const field = /^(\s*)([A-Za-z_]\w*)(\s+)([A-Za-z_][\w.]*)(\??(?:\[\])?\??)(.*)$/.exec(body)
  if (!field) {
    prismaRest(body, tokens)
    return
  }
  push(tokens, field[1] ?? '', 'plain')
  push(tokens, field[2] ?? '', 'property')
  push(tokens, field[3] ?? '', 'plain')
  const type = field[4] ?? ''
  // Scalars and model/enum references alike read as types.
  push(tokens, type, 'type')
  push(tokens, field[5] ?? '', 'plain')
  prismaRest(field[6] ?? '', tokens)
}

/** Attributes and their arguments: `@id`, `@@index([a, b])`, `@default(now())`, strings, numbers. */
function prismaRest(text: string, tokens: Token[]): void {
  let rest = text
  while (rest.length > 0) {
    const attribute = /^@@?[A-Za-z_][\w.]*/.exec(rest)
    if (attribute) {
      push(tokens, attribute[0], 'function')
      rest = rest.slice(attribute[0].length)
      continue
    }
    if (rest[0] === '"') {
      let end = 1
      while (end < rest.length && rest[end] !== '"') end += rest[end] === '\\' ? 2 : 1
      push(tokens, rest.slice(0, end + 1), 'string')
      rest = rest.slice(end + 1)
      continue
    }
    const number = /^-?\d+(\.\d+)?/.exec(rest)
    if (number) {
      push(tokens, number[0], 'number')
      rest = rest.slice(number[0].length)
      continue
    }
    const word = /^[A-Za-z_]\w*/.exec(rest)
    if (word) {
      const text = word[0]
      const after = rest.slice(text.length)
      let kind: TokenKind = 'plain'
      if (text === 'true' || text === 'false' || text === 'null') kind = 'literal'
      else if (/^\s*\(/.test(after)) kind = 'function'
      else if (/^\s*:/.test(after)) kind = 'plain'
      else if (/^[A-Z]/.test(text)) kind = 'constant'
      else kind = 'variable'
      push(tokens, text, kind)
      rest = after
      continue
    }
    const other = /^[^@"A-Za-z_\d-]+|^./.exec(rest)?.[0] ?? rest
    push(tokens, other, 'plain')
    rest = rest.slice(other.length)
  }
}

// ---------------------------------------------------------------- yaml, json, shell

function yamlLine(line: string): Token[] {
  const tokens: Token[] = []
  const comment = /(^|\s)#.*$/.exec(line)
  const body = comment ? line.slice(0, comment.index + comment[1]!.length) : line
  const key = /^(\s*-?\s*)([^\s:#'"][^:#]*?|"[^"]*"|'[^']*')(\s*:)(?=\s|$)/.exec(body)
  let rest = body
  if (key) {
    push(tokens, key[1] ?? '', 'punctuation')
    push(tokens, key[2] ?? '', 'storage')
    push(tokens, key[3] ?? '', 'plain')
    rest = body.slice(key[0].length)
  } else {
    const dash = /^\s*-\s/.exec(body)
    if (dash) {
      push(tokens, dash[0], 'punctuation')
      rest = body.slice(dash[0].length)
    }
  }
  if (rest.length > 0) pushScalar(tokens, rest)
  if (comment) push(tokens, line.slice(body.length), 'comment')
  return tokens
}

function pushScalar(tokens: Token[], text: string): void {
  const leading = /^\s*/.exec(text)?.[0] ?? ''
  const value = text.slice(leading.length)
  push(tokens, leading, 'plain')
  if (value.length === 0) return
  if (/^(true|false|null|yes|no|on|off|~)\s*$/i.test(value)) push(tokens, value, 'literal')
  else if (/^-?\d[\d_.]*\s*$/.test(value)) push(tokens, value, 'number')
  else if (/^[|>][-+]?\s*$/.test(value)) push(tokens, value, 'control')
  else if (/^[&*][\w-]+/.test(value)) push(tokens, value, 'variable')
  else push(tokens, value, 'string')
}

function jsonLine(line: string): Token[] {
  const tokens: Token[] = []
  const parts = line.split(/("(?:[^"\\]|\\.)*"\s*:?|-?\d[\d.eE+-]*|\btrue\b|\bfalse\b|\bnull\b)/)
  for (const part of parts) {
    if (part.length === 0) continue
    if (part.startsWith('"')) {
      if (/:\s*$/.test(part)) {
        const colon = part.lastIndexOf(':')
        push(tokens, part.slice(0, colon).trimEnd(), 'property')
        push(tokens, part.slice(part.slice(0, colon).trimEnd().length), 'plain')
      } else push(tokens, part, 'string')
    } else if (/^-?\d/.test(part)) push(tokens, part, 'number')
    else if (part === 'true' || part === 'false' || part === 'null') push(tokens, part, 'literal')
    else push(tokens, part, 'plain')
  }
  return tokens
}

function shellLine(line: string): Token[] {
  const tokens: Token[] = []
  const comment = /(^|\s)#.*$/.exec(line)
  const body = comment ? line.slice(0, comment.index + comment[1]!.length) : line
  const assignment = /^(\s*(?:export\s+)?)([A-Za-z_]\w*)(=)(.*)$/.exec(body)
  if (assignment) {
    push(tokens, assignment[1] ?? '', 'storage')
    push(tokens, assignment[2] ?? '', 'variable')
    push(tokens, '=', 'plain')
    push(tokens, assignment[4] ?? '', 'string')
  } else {
    push(tokens, body, 'plain')
  }
  if (comment) push(tokens, line.slice(body.length), 'comment')
  return tokens
}

/** Appends, merging with the previous token of the same kind. */
function push(tokens: Token[], text: string, kind: TokenKind): void {
  if (text.length === 0) return
  const last = tokens[tokens.length - 1]
  if (last && last.kind === kind) {
    last.text += text
    return
  }
  tokens.push({ text, kind })
}
