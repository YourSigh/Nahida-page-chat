# AGENTS.md

## Cursor Cloud specific instructions

This Chrome/Edge extension uses Manifest V3, esbuild and the Node.js built-in test runner. It has no application server or database.

### Key commands

| Action | Command |
|--------|---------|
| Install deps | `npm install` |
| Build (one-shot) | `npm run build` |
| Run tests | `npm test` |
| Dev watch mode | `npm run dev` |
| Regenerate icons | `npm run icons` |

### Development workflow

1. Optionally copy `.env.example` to `.env` to customize the public default endpoint and model.
2. Run `npm run dev` to start the esbuild watcher — it rebuilds `content.js` and `background.js` on file changes.
3. Load the extension as "unpacked" in Chrome (`chrome://extensions/` → Developer mode → Load unpacked → select `/workspace`).
4. Enter credentials on the extension's model settings page. After rebuilding, reload the extension and refresh any target tabs.

### Caveats

- **Tests** live in `test/`. The project has no lint script.
- **Build configuration** reads `LLM_API_BASE_URL` and `LLM_MODEL`. API keys belong in extension storage.
- **`sharp` (dev dependency)** is only needed for `npm run icons` (icon regeneration). It's a native module and may fail on some platforms; this does not affect the main build.
- **Built output is committed** — `content.js` and `background.js` are in the repo root (not gitignored). They get overwritten by `npm run build`.
