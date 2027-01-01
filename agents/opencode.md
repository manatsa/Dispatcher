# OpenCode

How OpenCode does what [the standard](../STANDARD.md) asks. Checked against https://opencode.ai/docs on 2026-12-24;
the CLI run invocations and install package re-checked against `opencode` 1.19.3 on 2027-01-01.

`opencode run --auto "<task>"` runs one task without a person (the builder); `opencode run --agent plan "<task>"`
runs the built-in `plan` agent, which "explores and plans without editing normal project files" — used for the
reviewer (no `--auto`, so a permission it would ask about is rejected, not approved, in a non-interactive run).
Plan mode is not an inviolable sandbox — a person's own opencode config can loosen it — so, as with every
reviewer, Dispatcher is what enforces read-only: it rejects a review whose worker changed the tree.

`--format json` (the `events` flag, verified against `opencode run --help` 1.19.3 on 2027-01-01) makes the run
print its raw JSON events, which Dispatcher reads for the live activity log. It is the same format `chat.ask`
already uses. An end-to-end run was not captured here because this machine had no opencode credentials.

| The standard asks for | In OpenCode |
|---|---|
| Instructions | `AGENTS.md`. In a folder without one it reads `CLAUDE.md`. |
| Rules for one part of the code | An `AGENTS.md` in that folder, loaded when it reads a file there |
| Repeatable jobs | `.opencode/skills/`, `.agents/skills/` or `.claude/skills/`, each `<name>/SKILL.md` with a `description` |
| Safe actions run, risky ones stop | `permissions` in `opencode.json`: `allow`, `ask` or `deny`. The last rule that matches wins. |
| The team's tools | `mcp.servers` in `opencode.json` (`mcp` directly in version 1) |
| Roles kept apart | `.opencode/agents/<role>.md`, with `permissions` rules that deny `edit` |
| A second agent reviews | Its GitHub action on `pull_request` |
| Upkeep on a schedule | Its GitHub action on `schedule` |
| Work with the laptop closed | The same GitHub action |

## What the audit reads

```json
{
  "id": "opencode",
  "name": "OpenCode",
  "command": "opencode",
  "run": { "builder": ["run", "--auto", "{task}"], "reviewer": ["run", "--agent", "plan", "{task}"], "events": ["--format", "json"] },
  "chat": { "model": "--model", "models": [], "list": ["models"], "ask": { "first": ["run", "--format", "json"], "next": ["run", "--format", "json", "--session", "{session}"] } },
  "install": { "unix": "npm install -g opencode-ai", "windows": "npm install -g opencode-ai" },
  "docs": "https://opencode.ai/docs/",
  "uses": ["(^|/)opencode\\.jsonc?$", "(^|/)\\.opencode/"],
  "instructions": ["AGENTS.md"],
  "alsoReads": ["CLAUDE.md"],
  "sharesAgentsMd": "native",
  "skills": "(^|/)\\.(opencode|agents|claude)/skills/(?:[^/]+/)*SKILL\\.md$",
  "stops": [{ "file": "(^|/)opencode\\.jsonc?$", "text": "\"(ask|deny)\"" }],
  "tools": [{ "file": "(^|/)opencode\\.jsonc?$", "key": "mcp" }],
  "ci": "opencode/github@|\\bopencode\\s+run\\b|(npm|npx|pnpm|bun|bunx)\\b[^\\n]*\\bopencode-ai\\b"
}
```
