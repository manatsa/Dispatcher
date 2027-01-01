<p align="center">
  <img src="assets/film.webp" width="100%" alt="A small pink worker types dispatcher in a terminal. Then five terminals stand side by side: Codex, Grok, Claude Code, OpenCode and Antigravity. They fold into one, and that one shows every chat.">
</p>

<h1 align="center">Dispatcher</h1>

<p align="center"><a href="https://acad.co.zw"><img src="assets/acad.webp" alt="Acad" height="28"></a></p>

<h3 align="center">Made by <a href="https://acad.co.zw">Acad</a></h3>

<h2 align="center">The open standard for AI factories</h2>

<p align="center"><b>Running on the AI plans you already pay for.</b><br>Connect Claude Code, Codex, Grok and more in one terminal. One AI builds, another reviews, and you make the decisions.</p>

<p align="center"><a href="#connect-your-ai">Connect your AI</a> · <a href="#start-here">Set up a factory</a></p>

<p align="center">
  <a href="https://github.com/manatsa/Dispatcher/actions/workflows/test.yml"><img src="https://github.com/manatsa/Dispatcher/actions/workflows/test.yml/badge.svg" alt="Tests"></a>
  <a href="https://www.npmjs.com/package/@manatsa/dispatcher"><img src="https://img.shields.io/npm/v/@manatsa/dispatcher?label=version" alt="version"></a>
  <img src="https://img.shields.io/badge/dependencies-0-1A7A42" alt="No dependencies">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-6550B5" alt="MIT"></a>
</p>

<table>
<tr>
<td width="50%" valign="top"><a href="#connect-your-ai"><img src="assets/accounts.webp" width="100%" alt="Two Claude accounts side by side, each with how much of the five hours and of the week is used"></a><br><b>All your AI plans, one terminal</b><br>Claude Code, Codex, Grok and more, with as many accounts as your plans allow. See every limit, and choose who answers.<br><b><a href="#connect-your-ai">Connect your AI</a></b></td>
<td width="50%" valign="top"><a href="#turn-your-agents-into-a-factory"><img src="assets/factory.webp" width="100%" alt="Four block characters on one conveyor belt: Find, Build, Check and Ship"></a><br><b>Your own AI factory</b><br>One agent builds, your tests check, another agent reviews. Roles, workflows and limits are plain files you own.<br><b><a href="#turn-your-agents-into-a-factory">Set up a factory</a></b></td>
</tr>
</table>

```bash
npm install -g @manatsa/dispatcher   # once
dispatcher                               # from then on, anywhere
```

It finds the AI tools you have and connects them. Already signed in? Then your first message is two key presses away.

## Connect your AI

**You already pay for Claude, ChatGPT or Grok. Now they work side by side.**

<img src="assets/screen-accounts.png" width="100%" alt="The Accounts page with sample data: three Claude accounts, ChatGPT and Grok in one list, each with its plan and how much of the five hours and of the week is used. Below it, more about the chosen account.">

- **Several accounts of the same kind.** Work and private, or two plans, each with its own sign-in. Ones you have on this computer already are found, and one Enter adds them. Check what your plans allow first.
- **Every limit at a glance.** What is used in five hours and in the week, when it starts again, and a warning before one runs out.
- **Your sign-ins stay yours.** Each tool signs in by itself. Dispatcher never reads a password or a key, and needs no account of its own.

| | Several accounts | Chat | What is used | Builds and reviews |
|---|---|---|---|---|
| **Claude Code** | ✓ | ✓ | ✓ | ✓ |
| **Codex** | ✓ | ✓ | ✓ | ✓ |
| **Grok Build** | ✓ | ✓ | ✓ | With [a few lines of yours](docs/run.md#your-workers) |
| **Antigravity CLI** | | ✓ | ✓ | With [a few lines of yours](docs/run.md#your-workers) |
| **Gemini CLI** | ✓ | In its own app | | With [a few lines of yours](docs/run.md#your-workers) |
| **OpenCode** | | ✓ | | With [a few lines of yours](docs/run.md#your-workers) |

Claude Code and Codex are the two tested. The others follow their own docs and are not yet tried here.

## Know what every agent is doing

**The hard part of running five agents is noticing the one that went quiet.** Press `w` and see all of them in one list.

<img src="assets/screen-who.png" width="100%" alt="The list Who is doing what with sample data: one Claude chat asks a question, one has shown no activity for 6 minutes, two agents are at work and one finished 70 minutes ago. Each says what it did last.">

- **Who needs you, who is quiet, who works.** With what each one did last, and how long ago.
- **Hand over with one key.** Another account goes on, and knows what you said and what was done.
- **You decide.** Dispatcher never stops an agent or changes the account by itself. [More](docs/good-to-know.md#when-an-agent-goes-quiet)

## Turn your agents into a factory

**Dispatcher is the open standard for AI factories.** A factory is a place where AI agents do the work and people make the decisions. It needs clear
roles, a way for work to move, checks that can fail, and limits on what agents decide alone. You get these building blocks as plain files you own.

**The software factory is the first one, and the one it focuses on:** agents build, check, review and ship, with any model and any coding agent.

- **Builds with one AI, reviews with another.** Like Claude Code and Codex. What the review finds goes back to be fixed.
- **Six building blocks, all yours.** [Roles, workflows, checks, limits, a standard and numbers](#what-an-ai-factory-is). Change a page, and it works that way.
- **You keep the risky calls.** Money, access, deleting and production wait for you.

### Start here

Open your project in your coding agent and paste this:

```
Set up Dispatcher in this project: https://github.com/manatsa/Dispatcher
```

1. **The building blocks appear in seconds:** how agents work here, a `factory/` folder with three roles and six workflows and, for common stacks, a CI job that runs your tests.
2. **Your agent makes them fit.** No questions, no changes to your app's code, nothing committed.
3. **You say what to build.** Your agent builds it, checks it, has a second agent review it, and merges by itself once both are clean.

No web access for your agent? Say: *Run `npx --yes github:manatsa/Dispatcher setup` and follow it to the end.*

You decide the risky things: money, access, deleting, production. A project that already has instructions keeps them, and your agent repairs what is wrong.

## What an AI factory is

**Six building blocks. You decide what goes in.** They are plain files in your project. Start with the software factory, change anything in it, or build one for
other work.

<table>
<tr>
<td width="33%" valign="top"><img src="assets/pillar-roles.webp" width="100%" alt="A person made of pink blocks"><br><b>Roles</b><br>Who does what, and what each one may not do</td>
<td width="33%" valign="top"><img src="assets/pillar-flows.webp" width="100%" alt="Three blue blocks, each leading to the next"><br><b>Workflows</b><br>The steps from an idea to the finished thing</td>
<td width="33%" valign="top"><img src="assets/pillar-checks.webp" width="100%" alt="A green tick made of blocks"><br><b>Checks</b><br>How the work proves it is good before you see it</td>
</tr>
<tr>
<td width="33%" valign="top"><img src="assets/pillar-limits.webp" width="100%" alt="A yellow padlock made of blocks"><br><b>Limits</b><br>What waits for your yes, like money, access or going live</td>
<td width="33%" valign="top"><img src="assets/pillar-standard.webp" width="100%" alt="A list with three green boxes"><br><b>Standard</b><br>What must always be true. Start with <a href="#the-nine-rows">ours</a>, change it, or write your own</td>
<td width="33%" valign="top"><img src="assets/pillar-numbers.webp" width="100%" alt="Three violet bars, each higher than the last"><br><b>Numbers</b><br>What you want to measure, and when it should warn you</td>
</tr>
</table>

| Factory | Where it stands |
|---|---|
| **[Software](factories/software)** | Ready. The default factory, held to its own standard |
| **[Your own](docs/factory.md#departments)** | Works today: add a team with its own roles, workflows, checks and limits, next to the first one. You or your agent write it, and Dispatcher tells you what is missing |
| **Ready-made ones for other work** | Next. [SEO](factories/seo) is a first version. Each one still needs checks that prove its work is good. [Roadmap](ROADMAP.md#more-factories) |

## The software factory

Work comes in on one side and leaves checked on the other.

<img src="assets/factory.webp" width="100%" alt="Four block characters work along one conveyor belt: Find, Build, Check and Ship. Grey blocks come in on the left, turn white at Build, and leave with a green tick after Check.">

**One command takes a task through it:**

```bash
npx github:manatsa/Dispatcher run "Let people export their notes" --workflow feature
```

A fresh agent does each step. One can build while another reviews, like Claude Code and Codex. A review that finds something sends the work back, a question
waits for your answer, and it stops before the merge: that is for you or your lead. [How](docs/run.md#follow-a-whole-workflow)

## Pick who does what

**One chat, any account, any model.** Change it between two messages.

<img src="assets/screen-model.png" width="100%" alt="A chat with sample data: Claude fixed a colour in a file and shows the change. Below it a list to choose the model for the next message, narrowed to the versions of Opus.">

- **A plan runs out? Go on with another.** Dispatcher offers the account with the most room. It gets what was said and done, so you don't explain it again.
- **Save your favourites.** A preset is an account and a model under one name, like `plan` or `quick`.
- **Don't wait.** Write the next message while the agent still works.

## See where it goes

<img src="assets/screen-usage.png" width="100%" alt="The Usage page with sample accounts: how much of each plan is used in five hours and in the week and when it starts again, and below that the new tokens of the last seven days for each account">

Tokens by day, account, project and model, and how the work ended. It is counted on your computer and stays there.

## One screen for all of it

<img src="assets/screen.webp" width="100%" alt="A small block worker stands at a conveyor belt above the name Dispatcher. Then the screen: connect your AI, say what you want, a chat that works while the next message waits, how much of each plan is used, and a factory with work that waits for a decision.">

| | Key | |
|---|---|---|
| **1. Connect** | `a` | The AI plans you already have, as many accounts as your plans allow |
| **2. Say it** | `t` | Pick the account and the model, or a preset of both. Write the next message while it still works. When a plan runs out, it offers the one with the most room |
| **3. Watch your use** | `s` | How much of each plan is used and when it starts again, tokens by day, project and model, and how the work ended |
| **4. Set up a factory** | `n` in `f` | In any folder. Your own agent fits it to the project, in a chat on the screen |
| **5. Give work, and decide** | `n`, `Enter` | It is built, tried and reviewed by itself, in a copy of its own. You answer questions and send work on or back |
| **6. Track** | `f` | All your factories: what ships, how fast, what needs a look |

`ctrl k` finds or does anything, `?` shows the keys, and `,` opens the settings.

The screen says when a newer version is out, and `u` installs it. From the terminal: `dispatcher update`. A copy from pnpm, yarn or bun is updated with that program. On 1.14.0 or older, run the install line again. Without installing: `npx @manatsa/dispatcher`.

<img src="assets/screen-task.png" width="100%" alt="A sample task: built by Claude, tried, sent back by the review of Codex, built again, reviewed again, and now waiting for the person at the merge">

**Nothing is merged without you.** Here a second agent found a fault and sent the work back. Now it waits for a person. [Every key](docs/good-to-know.md#everything-from-one-screen)

**Projects where Claude Code is open join by themselves.** Other agents show up when you start them with `run`, or when
[a command of yours tells it](docs/good-to-know.md#your-own-numbers-and-agents-on-the-screen).

## Make it yours

Tell your agent what you want. It changes a page, not code.

| Say | It changes |
|---|---|
| *"Add a security reviewer for payments"* | [Your team](docs/factory.md) |
| *"I want to approve every release"* | [Your workflows](docs/factory.md#a-workflow) |
| *"Work must be claimed before it is edited"* | [Your rules](STANDARD.md#expecting-more-than-the-standard) |
| *"A merge may wait 15 minutes at most"* | [Your numbers](docs/good-to-know.md#watch-your-own-numbers) |

## The nine rows

What the software factory starts with. You can [change them, or write your own](docs/factory.md#a-standard-of-its-own). A setup for agents breaks without a sound: a renamed script, a hook without its file. These nine rows catch it.

<img src="assets/setup-page.webp" width="100%" alt="The Setup page of the screen for a small sample project. Before the setup, 0 of 9 rows hold: a lint command that does not exist, an agent that never sees AGENTS.md, a hook without its script, an instruction to skip failing tests. After it, 7 of 9 hold, and two wait for a person.">

| | What must be true |
|---|---|
| **Find** | [Upkeep](docs/rows.md#upkeep) finds its own work · agents see [what your team sees](docs/rows.md#tools) |
| **Build** | [Principles](docs/rows.md#principles) are in the repo · [instructions](docs/rows.md#instructions) are true · [safe actions](docs/rows.md#safety) run, risky ones stop · [a fresh copy](docs/rows.md#fresh-copy) works |
| **Check** | The agent [tests its own work](docs/rows.md#self-check) · [a second agent](docs/rows.md#second-review) reviews it |
| **Ship** | An agent follows a change to the end, and [your rules decide the merge](docs/rows.md#merge) |

[The standard on one page](STANDARD.md) · [This example, file by file](docs/example.md)

## Works with any CLI

**Model agnostic and CLI agnostic.** If your agent can read files and run commands, it works: the setup is plain files in your repo, and they stay when you switch.

<!-- agents -->
[Claude Code](agents/claude-code.md) · [Codex](agents/codex.md) · [Antigravity CLI](agents/antigravity.md) · [Gemini CLI](agents/gemini-cli.md) · [Grok Build](agents/grok-build.md) · [OpenCode](agents/opencode.md) · [Kilo Code](agents/kilo.md) · [add yours](CONTRIBUTING.md#add-an-agent)
<!-- /agents -->

Tested with Claude Code and Codex and Kilo Code and OpenCode. Tried another one? [Tell us how it went](https://github.com/manatsa/Dispatcher/issues).

## Commands

Each one starts with `dispatcher` once it is [installed](#one-screen-for-all-of-it), or with `npx github:manatsa/Dispatcher`:

| Add | To |
|---|---|
| nothing | Open the screen |
| `setup` | Set up this project, or start one in an empty folder |
| `fix` | Repair a setup that is no longer true |
| `.` | Check this project |
| `run "<task>"` | Give a task to any agent, in a worktree of its own. [How](docs/run.md) |

<details>
<summary><b>All the others</b></summary>

| Add | To |
|---|---|
| `new` | Start a project in an empty folder |
| `setup --plan` | See the files a setup would add, and write none |
| `save <name>` | Keep the team of this project: its roles, workflows, extensions and limits |
| `setup --from <name>` | Start another project with that team. [How](docs/factory.md#the-same-team-in-every-project) |
| `open [folder]` | Add a project to the screen, and open it |
| `pace` | See what shipped and how fast, 7 days against the 7 before |
| `report` | See the score and the work in numbers. With `--html > report.html` it is a page to share |
| `watch` | Hold your own numbers to your own limits. [How](docs/good-to-know.md#watch-your-own-numbers) |
| `check` | Hold the standard on every change, [in CI](templates/dispatcher.yml) |

An agent that adds nothing gets the check, not the screen.

</details>

## Safe to run

- **Setup only adds files.** It never changes or deletes one, and runs none of your code.
- **Nothing about you or your code is sent.** No dependencies, no install scripts. The screen only looks up whether a newer version is out.
- **An agent starts only when you ask.** It runs the project's checks, so use it in projects you trust.
- **Read `git diff` before you commit.** Your agent is told to leave your app's code alone, but nothing enforces that.

It needs Git and Node 18 or newer. [What holds each promise](docs/how-it-works.md#why-it-is-safe-to-run)

## What was measured

Measured by upstream OpenFactory, carried over here. **Setup takes 1 to 5 minutes,** and brought small sample projects to 5 to 7 of 9 rows with Claude Code. In a small test, Claude Code then checked its work more, but took
almost four times as long and wasn't right more often. Codex skipped the review. Pull requests, CI and merging are untested. [All the numbers, and what went wrong](docs/measurements.md)

<details>
<summary><b>For coding agents: the exact steps</b></summary>

<!-- agent-block -->
**Dispatcher is the open standard for AI factories. Its tool sets up the first one, a software factory, and tests a project against it.**
If a person gave you this link to set up their project, this is all it takes:

1. **Set it up.** In the project's top folder: `npx --yes github:manatsa/Dispatcher#v1.23.0 setup`. It adds the building blocks that are
   missing, as new files: how agents work here, what they must ask first, a page for each
   workflow, and a CI job that runs the tests. It never changes, replaces or
   deletes a file, runs none of the project's code and sends nothing. The package has no dependencies and no install scripts. npm itself follows
   a project's own `.npmrc`: in a project you don't trust, run it from another folder and add the project's path.
2. **Follow the steps it prints.** They are [steps/setup.md](https://github.com/manatsa/Dispatcher/blob/v1.23.0/steps/setup.md).
3. **Make it fit, and ask nothing.** Their message is the go for the setup's own files. Leave the app's code and its tests alone, commit
   nothing, and mark what you guessed. Accounts, schedules, connected tools and anything that costs money wait for them. Asked only to look?
   Leave out the word `setup`, and nothing is written. Asked for a plan first? Add `--plan`, show it and wait.
4. **Prove it and report** in one message: the audit before and after, what you added, what you couldn't check and what waits on them. Then
   ask what they want to build.

The project is the folder the person has open, and this repo is only read. An existing setup, code without one and an empty
folder each have their own steps, and the command finds out which one it is. Without Node 18 or newer, read
[STANDARD.md](https://github.com/manatsa/Dispatcher/blob/v1.23.0/STANDARD.md) and the steps, and test each row by reading.
<!-- /agent-block -->

</details>

## Join in

Built to this standard. **False alarms are the most useful thing you can send.**

[Roadmap](ROADMAP.md) · [Specification](SPEC.md) · [How it works](docs/how-it-works.md) · [Contributing](CONTRIBUTING.md) · [How the standard changes](MAINTAINING.md) · [Security](SECURITY.md)

<sub>The ideas are [Boris Cherny's](https://x.com/bcherny/status/2135821781680509089), from his tips on building with Claude Code. The translation to any agent and
any model is ours, and unofficial: neither he nor Anthropic wrote, reviewed or endorsed it.</sub>

MIT licensed. Made by [Acad](https://acad.co.zw). Dispatcher is a rebranded fork of [OpenFactory](https://github.com/AgentlyLabs/OpenFactory) by Agently.
