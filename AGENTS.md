# Investigating Tieba backup issues

- Always use the live legacy desktop version of Tieba for browser inspections. Confirm that the legacy layout is active, then inspect the exact floor or nested reply and compare what it renders with the API response and the backup. If only the redesigned page is available, leave the visual check open.
- If Baidu asks for human verification, keep the visible browser window open and immediately ask the user to complete the challenge. Wait for verification, then resume the inspection in the same tab. Never silently skip this step or try to bypass the challenge.
- Base the fix on what the live page displays today. If the target remains inaccessible, tell the user what is still unverified and leave that part of the investigation open.

## Regression fixtures

- For every fix prompted by a failed backup, save the smallest relevant excerpt of the real API response or resource download in `tests/regression/`. Include the thread ID and, when applicable, the floor, post ID, nested reply ID and pagination cursor. Preserve missing fields, empty values and original types. Remove credentials and unrelated personal data.
- Load the fixture in an offline test that reproduces the failure and asserts the verified behavior. Reuse a fixture when multiple jobs fail in the same way. Inline synthetic examples can cover additional edge cases, but they do not replace the recorded case.

## Version bumps

- Bump the version whenever a commit changes the frontend or backend, including UI text, styles, the viewer and the userscript. This applies even when the user simply says “commit” or “commit and deploy”.
- Leave the version unchanged when neither the frontend nor the backend changes. This includes changes confined to documentation, `AGENTS.md`, tests or fixtures.
- When a bump is required, increment the development suffix by one unless the user specifies another version. Keep `package.json`, `package-lock.json`, the userscript version in `src/plugin/tsup.config.ts` and the README badge in sync. Run `npm run openapi:generate` to refresh `docs/openapi.json`.
- Before deploying, verify that the version has advanced since the last deployment if any frontend or backend changes are included.
