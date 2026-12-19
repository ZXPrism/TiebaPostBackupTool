# Investigating Tieba backup issues

- Always use the live legacy desktop version of Tieba for browser inspections. Confirm that the legacy layout is active, then inspect the exact floor or nested reply and compare what it renders with the API response and the backup. If only the redesigned page is available, leave the visual check open.
- If Baidu asks for human verification, keep the visible browser window open and immediately ask the user to complete the challenge. Wait for verification, then resume the inspection in the same tab. Never silently skip this step or try to bypass the challenge.
- Base the fix on what the live page displays today. If the target remains inaccessible, tell the user what is still unverified and leave that part of the investigation open.

## Regression fixtures

- For every fix prompted by a failed backup, save the smallest relevant excerpt of the real API response or resource download in `tests/regression/`. Include the thread ID and, when applicable, the floor, post ID, nested reply ID and pagination cursor. Preserve missing fields, empty values and original types. Remove credentials and unrelated personal data.
- Load the fixture in an offline test that reproduces the failure and asserts the verified behavior. Reuse a fixture when multiple jobs fail in the same way. Inline synthetic examples can cover additional edge cases, but they do not replace the recorded case.

## Git pushes

- Push to a Git remote only when the user explicitly requests a push for the current changes. A request to commit, deploy, or do both does not authorize a push. Previous pushes grant no standing permission.
- Deploy from the local commit. The deployment script packages local `HEAD` directly.

## Version bumps

- Bump the version whenever a commit changes the frontend or backend, including UI text, styles, the viewer and the userscript. This applies even when the user simply says “commit” or “commit and deploy”.
- Leave the version unchanged when neither the frontend nor the backend changes. This includes changes confined to documentation, `AGENTS.md`, tests or fixtures.
- When a bump is required, increment the development suffix by one unless the user specifies another version. Keep `package.json`, `package-lock.json`, the userscript version in `src/plugin/tsup.config.ts` and the README badge in sync. Run `npm run openapi:generate` to refresh `docs/openapi.json`.
- Before deploying, verify that the version has advanced since the last deployment if any frontend or backend changes are included.

## Changelog style

- Write `CHANGELOG.txt` in concise Simplified Chinese for people using the tool. Follow the commented template, keep the newest version first and use only the types that apply. A type may appear more than once.
- Check each release’s diff and relevant tests or regression fixtures before drafting. Verify the scope and user-visible outcome of each change. Keep separate fixes for the same thread under the versions that introduced them.
- Give each distinct change one `[类型] 更新内容` line. State the outcome in a short, direct sentence. Combine related details about the same feature into one entry.
- For backup fixes, name the affected content and say what happens to it. Specify whether it is saved for offline viewing, replaced, linked for on-demand loading or omitted. Saying only “不再导致备份失败” leaves the result unclear.
- Name any replacement and the exact condition that triggers it. For example, write “老帖中标识为空的表情会保存为「呵呵」，与贴吧显示一致。” Avoid implying that the original emoticon was recovered or that all unknown emoticons receive this treatment.
- Preserve the facts that identify the change when shortening an entry. For maintenance work, name the affected file or component and say what changed and why. Follow the author's example from dev.19.
  - `[维护] 在 AGENTS.md 中新增了与备份问题排查相关的提示词。`
- Omit usage instructions, incidental defaults, procedural steps and promotional wording. Keep technical details needed to identify the change or explain what users need to do, such as a required API migration.
- For the wind effect, write `[优化] 改进了雪花的显示效果。` Omit the description of how the flakes move and the separate note about when snowfall starts automatically.
- Keep relevant post links in the form `（#2108604282）` at the end of the sentence, before the final punctuation. Omit floor numbers and debugging details.
