# M2 Laptop Key Storage & Companion Credential Lifecycle

**Scope**: Architecture, threat model, storage comparison, IPC guarantees, lifecycle degradation, and legacy migration posture for eliminating plaintext on-disk storage of the laptop RSA-2048 private key across `packages/vscode-extension` and `packages/companion`.

---

## 1. Question & Threat Model

### 1.1 Core Question

> What is the minimum credential the companion daemon needs to maintain remote terminal connectivity, and can the daemon operate without ever writing the laptop RSA-2048 private key to disk?

### 1.2 Why Pre-M2 Disk Storage Was Unacceptable

Prior to M2, two code paths persisted the laptop's PKCS#8 RSA-2048 private key (`privateKeyPem`) in plaintext on disk under `~/.codelink/`:

1. **`~/.codelink/laptop_identity.json`** — `SessionManager.syncCompanionSession()` (`packages/vscode-extension/src/auth/SessionManager.ts`) read `privateKeyPem` out of `vscode.SecretStorage` and wrote it in plaintext JSON to `~/.codelink/laptop_identity.json`, leaving it on disk indefinitely even after `cleanupCompanionSession()`.
2. **`~/.codelink/active_session.json`** — `DaemonRelayManager.attachSession()` (`packages/companion/src/transport/DaemonRelayManager.ts`) copied the incoming `attach-session` payload (including `privateKeyPem`) into `this.activeSession` and serialized the whole object to `~/.codelink/active_session.json` via `savePersistedSession()`.

Leaving `privateKeyPem` in plaintext JSON files breaks the protection model of `vscode.SecretStorage`:

- **Discretionary-only filesystem protection**: Files rely solely on POSIX permissions (`0700` directory / `0600` file, subject to `umask` on pre-existing directories or overwrites) rather than OS-backed encryption at rest.
- **Broad exposure surface**: Any process running as `$UID`, home-directory backups, cloud-sync tools, dotfile snapshots, support bundles, or pre-unlock boot reads can exfiltrate the key with `cat`.
- **Full `LaptopAuth` authority**: As established in `docs/teamwork/M1_REQUEST_SIGNING.md`, possession of `(laptopId, privateKeyPem)` grants authority to sign v2 `X-Laptop-*` requests across every authenticated laptop endpoint (`POST /v1/sessions`, `GET /v1/sessions/:id/status` returning the 8-hour `role=host` JWT, `POST /v1/sessions/:id/companion-token` returning 1-hour `role=companion` JWTs, and `DELETE /v1/sessions/:id`).

### 1.3 Distinction from `~/.codelink/host_identity.json`

`~/.codelink/host_identity.json` (managed by `getOrCreateHostKeyPair()` in `packages/companion/src/bin/codelink-terminal.ts`, `mode 0o600`) holds a **separate X25519 libsodium keypair** used exclusively for mobile terminal E2EE pairing (`PairingManager`, `E2EESession`, and `PairedDeviceStore` SAS verification). It is **not** the RSA-2048 laptop identity key used to authenticate against `services/auth`. M2 eliminates on-disk storage of the RSA-2048 laptop auth key while leaving X25519 host E2EE identity untouched.

---

## 2. Minimum Credential Analysis

### 2.1 How the Companion Actually Uses the RSA Key

Across all of `packages/companion`, the RSA-2048 private key is used in **one** place: `requestCompanionToken()` in `DaemonRelayManager.ts`, which calls `POST /v1/sessions/:id/companion-token` on `services/auth` with v2 `X-Laptop-*` headers (`buildSignedRequestHeaders()`).

- `services/auth` (`services/auth/internal/handlers/sessions.go`) mints a **1-hour** `role=companion` RS256 JWT (`companionToken`), whereas the underlying session in Redis has an **8-hour** `activeTTL` (`services/auth/internal/repository/session_repo.go`).
- `DaemonRelayManager.scheduleTokenRefresh()` refreshes `companionToken` 5 minutes before expiry (every ~55 minutes) via `fetchFreshToken()` so long-lived detached terminal sessions remain connected to `services/relay` even when VS Code is closed.

### 2.2 Credential Model Comparison

| Option                                                  | Credential Held by Daemon                                 | Survives IDE Restart (>1h)?                                                                                                                          | RSA Key Disk Footprint       | Backend / Wire Impact                                                                                                    | Verdict                                               |
| ------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| **A. `SecretStorage` -> `0600` IPC -> Daemon RAM only** | `laptopId` + `privateKeyPem` in V8 heap RAM only          | **Yes** — daemon refreshes `companionToken` every ~55m independently of VS Code                                                                      | **Zero** private key on disk | **None**                                                                                                                 | **Chosen**                                            |
| **B. 1h `companionToken` JWT over `0600` IPC**          | 1h `companionToken` JWT only (no RSA key in daemon)       | **No** — token expires after 1h if VS Code is closed; breaks `docs/MANAGED_TERMINAL.md` detached survival unless `services/auth` TTL/refresh changes | **Zero** private key on disk | Requires `services/auth` TTL/endpoint changes for >1h detached sessions and `RelayClient` disconnect-on-expiry semantics | Good minimum credential for <=1h only; **not chosen** |
| **C. Signing oracle over IPC**                          | None (daemon sends RPC to extension to sign each request) | **No** — daemon cannot refresh tokens when VS Code is closed/restarted; fails standalone CLI/systemd operation                                       | **Zero** private key on disk | Requires new extension IPC server & RPC protocol                                                                         | **Rejected**                                          |

### 2.3 Decision Rationale

Option **B** (`companionToken` JWT) is the theoretical minimum credential for a <=1h connection to `services/relay`, but adopting it alone would silently drop detached terminal sessions after 1 hour whenever VS Code exits or restarts, and would require `RelayClient` disconnect/expiry semantics (including `expiresAt` millisecond-vs-second handling) or `services/auth` protocol changes.

Option **A** (`vscode.SecretStorage` -> `0600` Unix IPC -> daemon RAM only) achieves **zero RSA private key on disk** while preserving full >1h IDE-restart survival and requiring **zero** changes to `services/auth`, `services/relay`, `packages/protocol`, or `packages/mobile`.

---

## 3. Storage Comparison

| Dimension                                       | `vscode.SecretStorage` (`KeyManager.ts`)                                                                                                                                                                                                                                          | `~/.codelink/laptop_identity.json` (Legacy Disk)                                                                                                                         | Linux Keyring (`libsecret` / `gnome-keyring` / `KWallet`) in Daemon                                                                                                                                                                                                            |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Backing Store**                               | Encrypted inside VS Code storage (`state.vscdb`) via Electron `safeStorage` (macOS Keychain / Windows DPAPI / Linux `libsecret`). Keys: `codelink.rsa.privateKey`, `codelink.rsa.publicKey`. `laptopId` & `authServiceUrl` reside in `context.globalState` (`LaptopIdentity.ts`). | Unencrypted plaintext JSON at `~/.codelink/laptop_identity.json` (plus accidental copy in `active_session.json`).                                                        | Desktop D-Bus Secret Service (`org.freedesktop.secrets`) accessed via native addons (`keytar`, archived) or `secret-tool`.                                                                                                                                                     |
| **At-Rest Protection**                          | Encrypted by OS credential store; scoped to extension host.                                                                                                                                                                                                                       | Plaintext PEM; POSIX `0600`/`0700` DAC only.                                                                                                                             | Encrypted while keyring is locked; unlocked into keyring daemon on GUI login.                                                                                                                                                                                                  |
| **Systemd / Pre-Unlock / Headless / SSH / WSL** | Managed by VS Code / Remote-SSH extension host in the active user session.                                                                                                                                                                                                        | Readable at boot before unlock (exposed plaintext).                                                                                                                      | **Trap for `codelink-terminal.service`**: `WantedBy=default.target` with `loginctl enable-linger` starts before login unlock or without `DBUS_SESSION_BUS_ADDRESS`; key-based SSH has no PAM password unlock; headless/WSL/containers lack X11/Wayland for GUI unlock prompts. |
| **VS Code Restart (No Reboot)**                 | Persists and remains unlocked; daemon keeps `privateKeyPem` in RAM.                                                                                                                                                                                                               | Persists on disk.                                                                                                                                                        | Works only if GUI session remained unlocked and D-Bus is reachable.                                                                                                                                                                                                            |
| **M2 Role**                                     | **Authoritative persistent store** for RSA keypair.                                                                                                                                                                                                                               | **Eliminated** (never written; ignored on read by daemon; automatically zero-overwritten and unlinked by extension once `vscode.SecretStorage` holds canonical keypair). | **Rejected** for companion daemon.                                                                                                                                                                                                                                             |

---

## 4. Trust Boundary & `0600` Unix IPC Guarantees

```text
+-------------------------------------------------------------------+
| Local User Trust Boundary ($UID)                                  |
|                                                                   |
|  VS Code Extension Host                Companion Daemon (Node)    |
|  - KeyManager (vscode.SecretStorage)   - SocketServer (0600 IPC)  |
|  - SessionManager                      - DaemonRelayManager       |
|                                          * inMemoryPrivateKeyPem  |
|    attach-session (JSON over 0600 IPC)   * inMemoryLaptopId       |
|  ===================================>  - PtyManager / E2EE RAM    |
|                                                                   |
|  Disk (~/.codelink/, mode 0700):                                  |
|  - active_session.json (0600): metadata ONLY, zero privateKeyPem  |
|  - laptop_identity.json: NEVER written; zeroed & unlinked once    |
|    SecretStorage holds keypair (daemon ignores on read)           |
+-------------------------------------------------------------------+
```

### 4.1 Socket Paths & Filesystem DAC

`TerminalCompanionClient` (`packages/vscode-extension/src/terminal/TerminalCompanionClient.ts`) and `codelink-terminal.ts` resolve the IPC socket in order:

1. **Primary**: `$XDG_RUNTIME_DIR/codelink-terminal.sock` (typically `/run/user/<uid>/codelink-terminal.sock` inside a `0700` user-owned `tmpfs`).
2. **Fallback**: `~/.codelink/terminal.sock` inside `~/.codelink`.

In `SocketServer.start()` (`packages/companion/src/ipc/SocketServer.ts`):

- The parent directory is created with `mode: 0o700` (and `fs.chmodSync(dir, 0o700)` if pre-existing).
- Immediately upon `net.Server.listen()`, `fs.chmodSync(this.socketPath, 0o600)` sets owner-only read/write permissions on the socket inode.
- Although pure Node `net` does not inspect `SO_PEERCRED`, kernel filesystem DAC on the `0700` parent directory prevents non-owners (other than `root`) from traversing into the directory even during the micro-window between `listen()` and `chmodSync()`.

### 4.2 What the IPC Channel Guarantees

Because the VS Code extension host and the companion daemon already execute under the same local `$UID` trust boundary, passing `privateKeyPem` over the `0600` Unix domain socket directly into daemon V8 heap RAM:

1. Keeps `privateKeyPem` completely off persistent storage (kernel socket buffer -> daemon heap only).
2. Preserves the existing `$UID` local isolation boundary without introducing a second credential store in the daemon.
3. Never records `cmd.args` in `SocketServer` stdout logs or `AuditLogger`.

### 4.3 Hardening: Argument Validation, Error Redaction & In-Memory Isolation

- **Strict `attach-session` validation (`SocketServer.ts`)**: `sessionId` must be a non-empty string, and optional fields (`relayWssUrl`, `authUrl`, `laptopId`, `privateKeyPem`) must each be `string` when defined (`undefined` otherwise). Non-string arguments are rejected before reaching `DaemonRelayManager`.
- **Error & log redaction (`SocketServer.ts`, `DaemonRelayManager.ts`)**: Error strings returned in `IpcResponse.error` or logged to console are sanitized to strip PEM blocks (`-----BEGIN ...-----`) and `bearer`/`token` substrings so a failing command never leaks key material or JWTs.
- **Metadata-only disk state (`active_session.json`)**: `savePersistedSession()` constructs a fresh object containing strictly `{ sessionId, relayWssUrl, authUrl, laptopId, updatedAt }` with `0o700` dir / `0o600` file permissions. `this.activeSession` in `DaemonRelayManager` holds only `PersistedSessionMetadata`, and `loadPersistedSession()` discards any legacy `privateKeyPem` field if present on disk.
- **In-memory key isolation**: `DaemonRelayManager` keeps `inMemoryPrivateKeyPem` and `inMemoryLaptopId` in private fields cleared on `detachSession()` and `shutdown()`. A metadata-only `attachSession` (e.g. after enabling the service) preserves `inMemoryPrivateKeyPem` only when `laptopId` matches `inMemoryLaptopId` (or is omitted), never reusing Laptop A's key for Laptop B.

---

## 5. Reboot vs. IDE-Restart Lifecycle & Clean Degradation

### 5.1 Lifecycle Matrix

| Event                                      | Daemon RAM Key (`inMemoryPrivateKeyPem`) | Active PTYs & E2EE State                         | Behavior After Event                                                                                                                                                                                                                                  |
| ------------------------------------------ | ---------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **VS Code Restart / Crash (No Reboot)**    | **Preserved** in running daemon          | **Preserved**                                    | Daemon continues refreshing `companionToken` every ~55m and serving mobile E2EE sessions uninterrupted. If VS Code restarts and sees an enabled, unattached daemon, `TerminalStatusBar` re-syncs credentials over IPC.                                |
| **Daemon Started / Enabled After Pairing** | Empty initially, then populated via IPC  | Fresh daemon                                     | `TerminalStatusBar` invokes `onCompanionReady` (`sessionManager.syncActiveSession()`) on `startCompanionDaemon()`, `enableService()`, and `updateStatus()` (`enabled && !activeSessionId`), pushing active session + `privateKeyPem` over `0600` IPC. |
| **OS Reboot**                              | **Lost** (daemon starts with empty RAM)  | **Lost** (all PTY child processes die on reboot) | `autoAttachIfAvailable()` sees `active_session.json` without an in-memory key and degrades cleanly (returns `false`, zero timers, zero Auth/Relay traffic) until VS Code starts and attaches a session.                                               |

### 5.2 Why Reboot Loss Is Acceptable

1. All `PtyManager` / `SessionTable` child processes terminate on OS reboot (`docs/MANAGED_TERMINAL.md` guarantees survival across mobile drops and IDE restarts, not OS reboots).
2. Auth sessions in Redis expire in 8 hours (`activeTTL`).
3. The VS Code extension (`SessionManager._session` and `WsClient`) already keeps `laptopToken` in memory only and does not restore a pre-reboot active session without re-pairing or re-attaching.

### 5.3 Eliminating the Infinite Reconnect Loop (`autoAttachIfAvailable()`)

Pre-M2, if `active_session.json` existed on disk without `laptop_identity.json`, `autoAttachIfAvailable()` called `attachSession()` -> `connectWithBackoff()` -> `fetchFreshToken()`, which threw a missing-credentials error that `connectWithBackoff()` caught and fed into `scheduleReconnectBackoff()` — spinning in a 30-second retry loop indefinitely.

Under M2:

1. **`hasUsableCredentials(session)` pre-check**: `autoAttachIfAvailable()` verifies that `(effectiveLaptopId && effectivePrivateKeyPem)` is available in memory **before** calling `connectWithBackoff()`.
2. **Clean degradation**: When no key is in memory, `autoAttachIfAvailable()`:
   - Never reads `privateKeyPem` from `laptop_identity.json` or `active_session.json`.
   - Records non-secret diagnostic state (`lastError = 'Awaiting credentials from VS Code extension (no key in memory)'`) and logs once.
   - Does **not** call `connectWithBackoff()` or `scheduleReconnectBackoff()` (zero background retry timers, zero Auth/Relay requests).
   - Returns `false` while keeping `SocketServer` running for `status`, `pair`, `list-sessions`, and future `attach-session` IPC commands.
3. **`connectWithBackoff()` guard**: If `connectWithBackoff()` is invoked without credentials (for example via CLI `codelink-terminal attach <id>` while daemon RAM is empty), it records `lastError`, logs once, and does **not** schedule reconnect backoff.

---

## 6. Legacy `laptop_identity.json` Posture & Zero Client-Rebuild Impact

### 6.1 Authorized Automatic Overwrite-and-Unlink for Legacy `~/.codelink/laptop_identity.json`

Under the authorized M2 update, CodeLink transitions from the initial non-destructive ignore-and-warn default to **automatic zero-overwrite and unlink** of legacy plaintext `~/.codelink/laptop_identity.json` once `vscode.SecretStorage` holds the canonical RSA-2048 keypair:

1. **Non-mutating keypair check (`KeyManager.hasKeyPair()`)**:
   - Reads `codelink.rsa.privateKey` and `codelink.rsa.publicKey` from `vscode.SecretStorage` and returns `true` only when both are non-empty strings.
   - Never calls `generateKeyPairSync()`, never calls `secrets.store()`, and never mutates `SecretStorage` or writes keys to disk.
2. **Activation & session-sync cleanup triggers (`SessionManager`)**:
   - **On activation (`extension.ts`)**: Right after `laptopIdentity.ensureRegistered()` succeeds and `SessionManager` is constructed, `activate()` triggers `void sessionManager.cleanupLegacyIdentity()`. Because `cleanupLegacyIdentity()` checks `hasKeyPair()` first and never generates keys or throws, startup stays non-blocking and an empty `SecretStorage` never triggers a wipe.
   - **On session sync (`SessionManager.syncCompanionSession()`)**: After `getOrCreateKeyPair()` succeeds, `syncCompanionSession()` verifies canonical keypair presence (`privateKeyPem` and `publicKeyPem` are non-empty strings and `hasKeyPair()` resolves to `true`, guarded with `try/catch` around `hasKeyPair()` as a fail-safe) before calling `safeOverwriteAndUnlinkLegacyIdentity()`. Regardless of whether cleanup returns `true` or `false`, `syncCompanionSession()` always proceeds to persist metadata-only `active_session.json` (`0o600`) and send `attach-session` over `0600` IPC.
3. **Filesystem & TOCTOU safety invariants (`safeOverwriteAndUnlinkLegacyIdentity()`)**:
   - **Non-following stat & regular-file-only guard**: Uses `fs.lstatSync(legacyPath)`. Missing files (`ENOENT`) return `false` quietly with no warning. Any non-regular file (`!stat.isFile()`, including valid symlinks, dangling symlinks, directories, FIFOs, sockets, and device nodes) logs a clear warning and returns `false` without opening, overwriting, or unlinking.
   - **TOCTOU-hardened open & descriptor check**: Opens with `fs.constants.O_RDWR | O_NOFOLLOW` (when `O_NOFOLLOW` is supported) and re-checks `fs.fstatSync(fd).isFile()` before writing; non-regular targets close the descriptor and abort without modification.
   - **Full-length zero-fill, flush, close & unlink**: Overwrites `Math.max(stat.size, fdStat.size)` bytes from offset `0` using bounded `0x00` chunks (up to 64 KiB per write, advancing by actual `bytesWritten` returned by `fs.writeSync`), calls `fs.fsyncSync(fd)`, closes the descriptor (`fs.closeSync(fd)`), and unlinks the file (`fs.unlinkSync(legacyPath)`), logging an info notice without key material.
   - **Graceful error handling**: Concurrent `ENOENT` races return `false` quietly. Recoverable filesystem/permission errors (`EACCES`, `EPERM`, `EROFS`, `EBUSY`, `ELOOP`, etc.) log a non-secret warning and return `false` without throwing or breaking session activation, `active_session.json` persistence, or `attach-session` IPC.
4. **Why `DaemonRelayManager` remains unchanged**:
   - The companion daemon (`packages/companion/src/transport/DaemonRelayManager.ts`) has no access to `vscode.SecretStorage` and therefore cannot verify whether the canonical RSA keypair has already been secured there. Keeping the daemon strictly non-destructive (ignore-and-warn on any legacy `laptop_identity.json` or legacy `privateKeyPem` field) prevents the daemon from ever deleting a user's only key copy while still guaranteeing the daemon never reads or writes plaintext RSA keys on disk.

### 6.2 Zero Wire-Format or Client-Rebuild Impact

- **Backend & mobile untouched**: `services/auth` (`/v1/laptops/register`, `/v1/sessions*`, `LaptopAuth`), `services/relay` (`/ws`), `packages/protocol`, and `packages/mobile` require zero changes.
- **No client rebuild required**: Already-built mobile, web, auth, and relay deployments remain 100% compatible.
- **IPC compatibility preserved**: `TerminalCompanionClient` <-> `SocketServer` keeps the JSON `attach-session` command shape, with the daemon now holding `privateKeyPem` exclusively in RAM rather than writing it to disk.
