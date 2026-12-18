# Milestone M0 — Ground Truth Baseline

Recorded on branch `chore/m0-baseline` (zero product or test code changes).

## 1. Repository & Branch State

| Ref / Branch                 | Short SHA | Full SHA                                   | Notes                                   |
| ---------------------------- | --------- | ------------------------------------------ | --------------------------------------- |
| `HEAD` (`chore/m0-baseline`) | `ceb1c1d` | `ceb1c1d890829eb7d4c2930fbc101bc1a5bd4b28` | Branched from `staging`, clean worktree |
| `staging`                    | `ceb1c1d` | `ceb1c1d890829eb7d4c2930fbc101bc1a5bd4b28` | Local integration branch                |
| `main`                       | `6e7183a` | `6e7183abca9c04709d673eef68bc7720917c89c0` | Matches `origin/main`                   |
| `origin/staging`             | `6e7183a` | `6e7183abca9c04709d673eef68bc7720917c89c0` | Remote staging                          |
| `origin/main`                | `6e7183a` | `6e7183abca9c04709d673eef68bc7720917c89c0` | Remote main                             |

Local branches merged into `staging` (above `6e7183a`):

1. `chore/agent-docs` (`54edd5c`, merged at `fd40517`)
2. `chore/deploy-azure-vm` (`2c9b132`, merged at `a209429`)
3. `fix/extension-settings-scope` (`3b0ab4a`, merged at `9585968`)
4. `fix/relay-token-transport` (`803785c`, merged at `31ff618`)
5. `fix/request-signing-v2` (`101342e`, merged at `a458cac`)
6. `fix/auth-edge-hardening` (`6c508da`, merged at `ceb1c1d`)

## 2. Deployment & Script Existence Check

All four target paths exist in the `chore/m0-baseline` (`ceb1c1d`) checkout:

- `infra/prod/` — **exists** (contains `.env.example` and `docker-compose.yml`)
- `scripts/gen-secrets.sh` — **exists** (mode `0755`, 1,142 bytes)
- `scripts/verify-deploy.sh` — **exists** (mode `0755`, 5,454 bytes)
- `docs/DEPLOY_AZURE_VM.md` — **exists** (10,908 bytes)

## 3. `AUTH_HOST` and `RELAY_HOST` Records

- **`packages/mobile/eas.json`** (build profiles `preview`, `staging`, `production`):
  - `EXPO_PUBLIC_AUTH_URL`: `https://auth.20-6-74-79.sslip.io`
  - `EXPO_PUBLIC_RELAY_URL`: `wss://relay.20-6-74-79.sslip.io/ws`
- **`docs/DEPLOY_AZURE_VM.md` & `infra/prod/.env.example`**:
  - Use `AUTH_HOST` / `RELAY_HOST` placeholders (e.g., `https://<AUTH_HOST>`, `wss://<RELAY_HOST>/ws`), and reference the Azure VM IP `20.6.74.79` (`20-6-74-79.sslip.io` in existing Caddy config).
- **User-confirmed hosts**:
  - `AUTH_HOST=auth.20-6-74-79.sslip.io`
  - `RELAY_HOST=relay.20-6-74-79.sslip.io`

## 4. Ordered Gate Sequence Results (Non-Sandboxed Host Run)

All 8 gate commands were run in exact order on `chore/m0-baseline` (`ceb1c1d`) on the host (`BypassSandbox`) without skipping intermediate failures.

| #   | Command                                            | Exit Code | Status            | Notes                                                                                                                                                                                                                                                                                                                                                     |
| --- | -------------------------------------------------- | --------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `npm ci --legacy-peer-deps`                        | `0`       | PASS              | Clean install completed with scripts enabled (no `--ignore-scripts`)                                                                                                                                                                                                                                                                                      |
| 2   | `npm run build`                                    | `0`       | PASS              | All workspace TypeScript builds succeeded                                                                                                                                                                                                                                                                                                                 |
| 3   | `npm run lint`                                     | `0`       | PASS              | ESLint passed with 0 errors                                                                                                                                                                                                                                                                                                                               |
| 4   | `npm run format:check`                             | `1`       | FAIL              | 61 files reported: 60 gitignored files under `packages/mobile/android/` plus 1 tracked file (`packages/vscode-extension/src/terminal/TerminalStatusBar.ts`); all other tracked `*.{ts,tsx,json,md}` files passed `prettier --check`                                                                                                                       |
| 5   | `npm run typecheck`                                | `0`       | PASS              | All 4 workspace `tsc --noEmit` checks passed                                                                                                                                                                                                                                                                                                              |
| 6   | `npx vitest run`                                   | `1`       | FAIL              | 42/43 test files passed, 270/271 tests passed; ONLY `packages/companion/src/pty/PtyManager.test.ts:77:27` failed (`expected '' to be 'alive'`). `DaemonRelayIntegration.test.ts` and `ManualPipelineTest.test.ts` passed when `$HOME` was writable (earlier sandboxed run also observed `PtyManager.test.ts:87` failing with `expected 'alive' to be ''`) |
| 7   | `npm run test:go`                                  | `0`       | PASS (with skips) | Passed; 2 database/repository tests (`TestLaptopAuth_WithDatabase` and `TestLaptopRepository`) skip when `POSTGRES_URL` and `REDIS_URL` are unset (`localhost:5432` unreachable)                                                                                                                                                                          |
| 8   | `go vet ./...` (`services/auth`, `services/relay`) | `0` / `0` | PASS              | Clean output (0 issues) in both Go modules                                                                                                                                                                                                                                                                                                                |

### Exact Last 10 Lines of Real Output

#### Gate 1: `npm ci --legacy-peer-deps` (exit code `0`)

```text
Some issues need review, and may require choosing
a different dependency.

Run `npm audit` for details.
npm warn install-scripts 2 packages have install scripts not yet covered by allowScripts:
npm warn install-scripts   dtrace-provider@0.8.8 (install: node-gyp rebuild || node suppress-error.js)
npm warn install-scripts   node-pty@1.1.0 (install: node scripts/prebuild.js || node-gyp rebuild; postinstall: node scripts/post-install.js)
npm warn install-scripts
npm warn install-scripts Run `npm install-scripts ls` to review, or `npm install-scripts approve <pkg>` to allow.
```

#### Gate 2: `npm run build` (exit code `0`)

```text
> tsc


> codelink-extension@2.0.0 build
> tsc


> @codelink/companion@2.0.0 build
> tsc
```

#### Gate 3: `npm run lint` (exit code `0`)

```text

> codelink@2.0.0 lint
> eslint . --ext .ts,.tsx --ignore-path .eslintignore
```

#### Gate 4: `npm run format:check` (exit code `1`)

```text
[warn] packages/mobile/android/app/.cxx/RelWithDebInfo/476x6n2i/x86/android_gradle_build_mini.json
[warn] packages/mobile/android/app/.cxx/RelWithDebInfo/476x6n2i/x86/android_gradle_build.json
[warn] packages/mobile/android/app/.cxx/RelWithDebInfo/476x6n2i/x86/compile_commands.json
[warn] packages/mobile/android/app/.cxx/RelWithDebInfo/476x6n2i/x86/prefab_config.json
[warn] packages/mobile/android/app/.cxx/tools/release/arm64-v8a/compile_commands.json
[warn] packages/mobile/android/app/.cxx/tools/release/armeabi-v7a/compile_commands.json
[warn] packages/mobile/android/app/.cxx/tools/release/x86_64/compile_commands.json
[warn] packages/mobile/android/app/.cxx/tools/release/x86/compile_commands.json
[warn] packages/vscode-extension/src/terminal/TerminalStatusBar.ts
[warn] Code style issues found in 61 files. Run Prettier with --write to fix.
```

Read-only verification of tracked files via `git ls-files '*.ts' '*.tsx' '*.json' '*.md' | xargs npx prettier --check` exited `1` solely on `packages/vscode-extension/src/terminal/TerminalStatusBar.ts`; all other tracked files matched Prettier formatting.

#### Gate 5: `npm run typecheck` (exit code `0`)

```text
> cd packages/vscode-extension && tsc --noEmit


> codelink@2.0.0 typecheck:mobile
> cd packages/mobile && tsc --noEmit


> codelink@2.0.0 typecheck:companion
> cd packages/companion && tsc --noEmit
```

#### Gate 6: `npx vitest run` (exit code `1`)

```text
     79|     // Terminate session

⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯


 Test Files  1 failed | 42 passed (43)
      Tests  1 failed | 270 passed (271)
   Start at  14:34:31
   Duration  2.18s (transform 4.06s, setup 0ms, import 7.30s, tests 7.59s, environment 8ms)
```

Failure detail:

- `packages/companion/src/pty/PtyManager.test.ts:77:27` (`PtyManager > cleans up process tree on session kill (no orphaned background processes)`): `AssertionError: expected '' to be 'alive' // Object.is equality` (the process spawned by `PtyManager` had not yet started/written its child state before `expect(isAliveBefore).toBe('alive')`; note also that in an earlier sandboxed run, `PtyManager.test.ts:87` failed with `AssertionError: expected 'alive' to be ''`).
- `DaemonRelayIntegration.test.ts` (4 tests) and `ManualPipelineTest.test.ts` (1 test) passed in this non-sandboxed run with writable `$HOME`.

#### Gate 7: `npm run test:go` (exit code `0`)

Note: `POSTGRES_URL` and `REDIS_URL` are unset in this environment; two database/repository tests (`TestLaptopAuth_WithDatabase` in `services/auth/internal/middleware/laptop_auth_test.go` and `TestLaptopRepository` in `services/auth/internal/repository/laptop_repo_test.go`) skip because Postgres on `localhost:5432` is unreachable.

```text
?   	github.com/gagan-devv/codelink/services/auth/internal/db	[no test files]
?   	github.com/gagan-devv/codelink/services/auth/internal/domain	[no test files]
ok  	github.com/gagan-devv/codelink/services/auth/internal/handlers	(cached)
ok  	github.com/gagan-devv/codelink/services/auth/internal/middleware	(cached)
ok  	github.com/gagan-devv/codelink/services/auth/internal/repository	(cached)
?   	github.com/gagan-devv/codelink/services/relay/cmd/server	[no test files]
?   	github.com/gagan-devv/codelink/services/relay/internal/auth	[no test files]
?   	github.com/gagan-devv/codelink/services/relay/internal/config	[no test files]
ok  	github.com/gagan-devv/codelink/services/relay/internal/relay	0.837s
ok  	github.com/gagan-devv/codelink/services/relay/internal/session	(cached)
```

#### Gate 8: `go vet ./...` in `services/auth` and `services/relay` (exit codes `0` / `0`)

`services/auth`:

```text
(no output; exit code 0)
```

`services/relay`:

```text
(no output; exit code 0)
```
