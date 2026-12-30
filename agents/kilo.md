# Kilo Code

How Kilo Code does what [the standard](../STANDARD.md) asks. The CLI (`kilo`, a fork of
OpenCode) and the VS Code extension share this configuration. Checked against
https://kilo.ai/docs on 2026-12-30.

| The standard asks for | In Kilo Code |
|---|---|
| Instructions | `AGENTS.md` at the project root (the name must be uppercase; `AGENT.md` is a fallback). It is always loaded when present. A per-folder `AGENTS.md` is read when the agent opens a file in that folder. `.claude/` is read too, for compatibility. |
| Rules for one part of the code | A file under `.kilo/rules/`, or named in the `instructions` key of `kilo.jsonc`. Legacy `.kilocode/rules/` is still read. |
| Repeatable jobs | `SKILL.md` under `.kilo/skills/`, `.agents/skills/` or `.claude/skills/`. |
| Safe actions run, risky ones stop | `"allow"`, `"ask"` and `"deny"` permissions in `kilo.jsonc`. A non-interactive run auto-rejects any request it would have to ask about. |
| The team's tools | The `mcp` key in `kilo.jsonc`. `kilo mcp` manages them. |
| Roles kept apart | Agents as Markdown files under `.kilo/agents/`. `kilo agent` manages them. Legacy `.kilocode/agents/` is still read. |
| A second agent reviews | Not built in. Run it in CI. |
| Upkeep on a schedule | Not built in. Run it from a scheduled CI job. |
| Work with the laptop closed | Not built in. Run it in CI. |

`kilo run --auto "<task>"` runs one task without a person; `kilo` with no argument opens its
terminal UI. The CLI needs Kilo 1.0 or later.

## What the audit reads

```json
{
  "id": "kilo",
  "name": "Kilo Code",
  "command": "kilo",
  "install": { "unix": "npm install -g @kilocode/cli", "windows": "npm install -g @kilocode/cli" },
  "docs": "https://kilo.ai/docs/cli",
  "uses": ["(^|/)kilo\\.jsonc?$", "(^|/)\\.kilo(code)?/", "(^|/)\\.kilocodemodes$"],
  "instructions": ["AGENTS.md", "AGENT.md"],
  "alsoReads": ["CLAUDE.md"],
  "sharesAgentsMd": "native",
  "rules": "(^|/)\\.kilo(code)?/rules/(?:[^/]+/)*[^/]+\\.md$",
  "skills": "(^|/)\\.(kilo|agents|claude)/skills/(?:[^/]+/)*SKILL\\.md$",
  "subagents": "(^|/)\\.kilo(code)?/agents?/[^/]+\\.md$",
  "stops": [{ "file": "(^|/)kilo\\.jsonc?$", "text": "\"(ask|deny)\"" }],
  "tools": [{ "file": "(^|/)kilo\\.jsonc?$", "key": "mcp" }],
  "ci": "@kilocode/cli|\\bkilo\\s+run\\b"
}
```
