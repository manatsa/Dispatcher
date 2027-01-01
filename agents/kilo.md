# Kilo Code

How Kilo Code does what [the standard](../STANDARD.md) asks. The CLI (`kilo`, a fork of
OpenCode) and the VS Code extension share this configuration. Checked against
https://kilo.ai/docs on 2026-12-30; the CLI run invocations re-checked against `kilo` 7.8.40 on 2027-01-01.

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

`kilo run --auto "<task>"` runs one task without a person (the builder); `kilo` with no argument opens its
terminal UI. The CLI is an OpenCode fork and shares its flags: `kilo run --agent plan "<task>"` runs the
built-in `plan` agent for the reviewer (no `--auto`), which plans without editing normal project files. Plan
mode is not an inviolable sandbox — a person's own config can loosen it — so, as with every reviewer,
Dispatcher is what enforces read-only: it rejects a review whose worker changed the tree.

Kilo has a `--format json` flag (verified against `kilo run --help` 7.8.40 on 2027-01-01, whose options match
`opencode` exactly), so in principle its live activity could stream like OpenCode's. It is not wired yet: Kilo's
events are read only once a real `kilo run --format json` has been captured and confirmed to match the OpenCode
parser, since a drift in its stream would make every step read as unfinished. Until then Kilo's log shows at the
end, from its handover.

## What the audit reads

```json
{
  "id": "kilo",
  "name": "Kilo Code",
  "command": "kilo",
  "run": { "builder": ["run", "--auto", "{task}"], "reviewer": ["run", "--agent", "plan", "{task}"] },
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
