# Dispatcher Desktop

A desktop GUI for Dispatcher, for people who would rather not use a terminal. It wraps the
same Node engine in `../src`; the core stays dependency-free and this folder never ships inside
the npm package.

## Develop

```
cd desktop
npm install
npm run dev
```

If `npm install` finishes but the app fails with "Electron failed to install correctly", the
Electron binary did not download. Re-run `node node_modules/electron/install.js`, or on a
restricted network extract the cached zip (`~/Library/Caches/electron/*/electron-*.zip`) into
`node_modules/electron/dist/` and write `node_modules/electron/path.txt` with
`Electron.app/Contents/MacOS/Electron` (no trailing newline).

## Build and package

```
npm run build          # bundles main, preload, renderer into out/
npm run dist           # electron-builder: .dmg (mac) + .exe (win), unsigned
```

Packaging copies the engine (`src/` and its sibling asset folders) into `resources/engine` so
`import.meta.url` keeps resolving `agents/`, `factories/`, `templates/`, `steps/`, `docs/`.

## What works now

- **Look:** pick a project folder, see the real audit — every row with its true state
  (holds / broken / needs a look / skipped) and the evidence file and line.
- **Set it up:** preview the exact new files `setup` would add (with why), confirm, then write
  them. Create-only: nothing existing is changed, deleted, or committed. Shows rows-before vs
  rows-after.
- **Run:** lists the agents installed for the folder and starts the one you pick in a real
  terminal (node-pty + xterm.js), only on an explicit click. Output is sanitised for recognised
  keys before it crosses IPC (with a boundary buffer for keys split across chunks); the session
  is killed on stop and on window close.
- **Pace / Goals / Accounts** tabs, over the matching readers.

## Architecture

- `src/main` (ESM) loads the engine at runtime by absolute path and exposes an allow-listed IPC
  bridge. `src/preload` is bundled to CommonJS (sandboxed preload cannot be ESM). `src/renderer`
  is React + Vite.
- Hardening: sandbox on, context isolation on, node integration off, strict CSP, navigation and
  popups denied, permissions denied, external links open in the OS browser. Folder access is
  gated to folders the user picked this session; `setup-apply` re-plans from fresh facts rather
  than trusting the renderer.

## Not done yet (see the plan)

- **Teams** management and a **usage** tab; a `watch` UI tab.
- Windows packaging (the `.dmg` is built here; `.exe` needs a Windows or wine build).
- Signing: deferred, unsigned pilot. The config has a stub to flip to a cert later.
- A live click-through on a real display (the headless build, smoke, engine-import and
  secret-split tests pass; a human still needs to eyeball it once).
