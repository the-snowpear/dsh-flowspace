# FlowSpace

- Target the published DeepSeek Harness `0.2.2-rc.3` packages. Check `git status --short` before editing and preserve other contributors' changes. Git provides the baseline for tracked files. Back up untracked work and high-risk batch edits as needed.
- Use the native DSH Session, embedded Conversation factory, approvals and storage domain.
- Keep the workflow scheduler in the Host. Rendering never drives execution. Runtime state and editable canvas documents are separate. Undo must not replay a prompt.
- Validate inputs at the executing Host boundary. Reuse the existing validation there.
- On Windows, prefer Git Bash at `D:\Program Files\Git\bin\bash.exe`, invoked through PowerShell if the shell selector resolves to WSL. Use the [AI project index](docs/ai-index.md) to locate source and tests.

## Validation

- For daily edits run `pnpm check` (`check:fast`). It builds first, then runs incremental typechecking and fast domain tests in parallel. Visually check UI and styling with `pnpm dev:mock`. Routine UI changes do not require SSR markup assertions, Playwright screenshots or SHA-256 evidence lists.
- For native DSH integration, scheduler changes and before merging a development stage, also run `pnpm test:smoke`. Run `pnpm test:heavy` when changing process runners or `HostGitService`.
- Before release, run `pnpm pack:plugin`, `node scripts/package-smoke.mjs` and `pnpm test:smoke:process`. `pnpm check:full` forces all build outputs, typechecks and runs both unit tiers.

## Test organization

- Add regressions to the corresponding domain file. Avoid phase and review filenames such as `step*`, `p0`–`p3` and `review-fixes`.
- Test behavior, state and contracts. Source regexes, CSS pixel/color locks and text or HTML snapshots do not belong in these suites.
- Fast tests share processes. Restore changed globals, registrations and environment variables in test cleanup. Keep real external processes in `test/heavy/` and use injected clocks or short timeouts for fast tests that would otherwise wait longer than 100 ms.
