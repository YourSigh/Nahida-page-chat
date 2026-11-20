# Real-browser extension regression harness

Run from the repository root:

```sh
npm install
npm install --no-save --no-package-lock playwright
npx playwright install chromium
npm run build
node scripts/browser-qa/run.mjs
```

This loads the actual unpacked extension into an isolated Chromium profile, serves a localhost fixture and deterministic OpenAI-compatible API, submits requests through the extension chat UI, and checks tool evidence plus the resulting DOM. No provider credentials, personal browser profile, or external website is used.

Set `CHROMIUM_PATH` to an installed Chromium executable that accepts unpacked extensions if needed. Set `QA_HEADED=1` to run visibly or `QA_OUTPUT` to choose the report and screenshot directory (default `qa-output/`).

Coverage includes occluded controls, actions inside dialogs, open shadow roots, ordinary controls, verified and rejected re-renders, and a 20-question form in a nested scroller. The long-form case checks that repeated choice labels map to distinct questions, batches replace preselected choices and can be repeated without additional changes, and the local confirmation records exactly the verified answers. The mock provider picks predetermined answers to exercise the extension's tools.
