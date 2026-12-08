# Gitenko

A Git pane for Claude Code that sits beside the chat, so you can review and commit what Claude changed without leaving the app.

## Features

- **Staged, Changes and Untracked** sections, each collapsible, with +/− line counts and file-type icons.
- **Inline diffs** under each file, with syntax highlighting for TypeScript, TSX/JSX, CSS, JSON, YAML, shell and Prisma, and "N unmodified lines" expanders.
- **Stage, unstage, discard or delete** a file from its row. Discarding or deleting asks for confirmation first.
- **Review flow**: staging the open file opens the next one and scrolls to its section.
- **Ask Claude about lines**: pick lines by their numbers and send them to the prompt, or mention a file.
- **Open a file** inside Claude Code from its row.
- **Commit and push** from the header, with feedback for each, or ask Claude to write the commit.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install gitenko --marketplace Didenko17/gitenko
```

Answer `y` to add the marketplace, then choose a scope (user scope makes it available in every session).

From a shell:

```bash
claude plugin install gitenko --marketplace Didenko17/gitenko
```

In the Claude desktop app, where `/plugin` does not run: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `Didenko17/gitenko`, then **Add plugin**.

## Use

Run `/git` to open the pane. It refreshes on its own and after each action.

## Development

The plugin is a single hooks module (`hooks/register.tsx`) with Git parsing in `hooks/git.ts` and the highlighter in `hooks/highlight.ts`.

```bash
claude plugin validate .
claude plugin test .
```

## License

MIT
