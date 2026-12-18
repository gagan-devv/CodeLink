# M1 Request Signing & Trust Boundary (`services/auth` & Laptop Clients)

**Scope**: Security audit, route threat model, and design note for CodeLink laptop request authentication across `services/auth`, `services/relay`, `packages/vscode-extension`, `packages/companion`, and `packages/mobile`.

---

## 1. Audit Summary

| Phase                  | Commit / State                                        | Architecture & Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Security & Operational Impact                                                                                                                                                                                                                                              |
| ---------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Pre-v2**             | `6e7183a` (`main`)                                    | `LaptopAuth(laptopRepo *repository.LaptopRepository)` required 2 headers (`X-Laptop-Id`, `X-Laptop-Sig`) and verified `rsa.VerifyPKCS1v15` over **raw request body bytes only**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | **Critical replay flaw**: Empty-body (`""`) and constant-body (`"{}"`) requests produced identical signatures across HTTP methods, URL paths, session IDs, and time. Tight coupling to concrete `*repository.LaptopRepository` also blocked unit testing without Postgres. |
| **Request Signing v2** | `101342e` (merged to `staging`, present at `a812248`) | Decoupled `LaptopLookup` and `NonceStore` (`RedisNonceStore` using `SETNX` with `600s` TTL). Enforced 4 headers (`X-Laptop-Id`, `X-Laptop-Sig`, `X-Laptop-Ts`, `X-Laptop-Nonce`), canonical 5-line string (`METHOD\nESCAPED_PATH\nTIMESTAMP_MS\nNONCE\nSHA256_HEX(BODY)`), `±300s` skew window, and CORS allowlist updates. Updated `vscode-extension` (`KeyManager.ts`, `authClient.ts`) and `companion` (`DaemonRelayManager.ts`).                                                                                                                                                                                                                                                                                                                                                                                                      | Eliminates cross-route, cross-session, and time-unbounded signature replay; v1 2-header requests are rejected with `401` (`reason: "missing field"`).                                                                                                                      |
| **M1 Hardening**       | `feat/m1-request-signing-trust-boundary`              | Preserves v2 wire protocol verbatim while closing edge-case, availability, DoS, and test gaps: (1) `LaptopAuthWithClock` injectable clock alongside `LaptopAuth`; (2) `c.Request.Body == nil` guard (treated as `[]byte{}`); (3) `laptopRepo == nil \|\| nonceStore == nil` fail-closed `503` guard after format checks; (4) `errors.Is(err, repository.ErrLaptopNotFound)` (`401`) vs transient DB errors (`503`), preventing `SessionManager.reRegister()` -> `resetIdentity()` from wiping valid laptop RSA keys during DB outages; (5) pre-auth per-IP rate limiter (`300/min/IP`) before `LaptopAuth` (complementing post-auth `60/min/laptopID`); (6) handler auth tests for `Status` and `Revoke`; (7) `authClient.ts` explicit non-string body handling/rejection; (8) Go <-> TypeScript deterministic golden-vector parity test. | Prevents nil-dereference panics, identity destruction on transient Postgres outages, and unauthenticated DB/RSA exhaustion while proving Go/TS cryptographic parity.                                                                                                       |

---

## 2. Route Enumeration & Threat Table

### 2.1 Complete Route Inventory

**`services/auth` (`services/auth/cmd/server/main.go`)**:

- **Public routes**:
  - `GET /healthz` — service health probe (`200 OK`).
  - `POST /v1/laptops/register` (`registerLimiter`: `10/min/IP` + `ipRegistrationTracker`: `50` distinct keys/hr/IP) — registers an RSA SPKI public key and returns `laptopId`.
  - `POST /v1/sessions/:id/join` (`joinLimiter`: `30/min/IP`) — mobile client joins a pending session using the QR HMAC-SHA256 `challenge` and `mobileDeviceId`; returns `mobileToken` (`role=client`, 8h).
- **Authenticated laptop routes** (behind pre-auth IP limiter -> `LaptopAuth` -> `authedLimiter` `60/min/laptopID`):
  - `POST /v1/sessions` (`SessionHandler.Create`) — creates a pending session and QR payload (`sessionId`, `challenge`). Checks `req.LaptopID == laptopID` (`403` on mismatch) and `requestedAt` within `±5m`.
  - `GET /v1/sessions/:id/status` (`SessionHandler.Status`) — polls session state; once active, returns `mobileDeviceId` and **8-hour `laptopToken` (`role=host` JWT)**. Checks `data.LaptopID == laptopID` (`403`).
  - `POST /v1/sessions/:id/companion-token` (`SessionHandler.CompanionToken`, + `10/min/sessionID` limiter) — mints **1-hour `role=companion` JWT** for an active session. Checks `data.LaptopID == laptopID` (`403`).
  - `DELETE /v1/sessions/:id` (`SessionHandler.Revoke`) — revokes a session in Postgres and Redis (`204 No Content`). Checks `data.LaptopID == laptopID` (`403`).
- **Absent routes**: No `/v1/laptops/:id` delete or key-rotation endpoints exist.

**`services/relay` (`services/relay/cmd/server/main.go`)**:

- `GET /healthz` — public health probe (`200 OK`).
- `GET /ws` — WebSocket upgrade authenticated solely via RS256 JWTs (`Sec-WebSocket-Protocol: codelink.jwt.<tok>` or `Authorization: Bearer <tok>`) issued by `services/auth`; never processes `X-Laptop-*` signatures.

### 2.2 Threat Table (Replaying a v1 Body-Only / Empty-Body Signature)

Every handler behind `LaptopAuth` derives caller identity strictly from `c.GetString("laptopID")` (set only after verification) and compares `data.LaptopID != laptopID` (`403 Forbidden`), blocking cross-laptop IDOR. The threat below models an attacker replaying a captured v1 signature from the **same** victim `laptopID`:

| Route (behind `LaptopAuth`)             | Client Body                    | What Replaying a v1 Signature Buys an Attacker                                                                                                                                                                                                                                                                                | Severity     | How v2 + M1 Mitigates It                                                                                                                                                |
| --------------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/sessions/:id/status`           | Empty (`""`)                   | **Session & Host JWT Theft**: Any captured empty-body signature (from another `status` poll or `DELETE`) replays cleanly against any `sessionId` owned by the victim laptop, allowing the attacker to poll and steal the 8-hour `laptopToken` (`role=host`) and hijack the relay host slot.                                   | **Critical** | Canonical string binds `GET` + exact `/v1/sessions/:id/status` + `tsMs` (`±300s`) + single-use 128-bit `nonce` claimed via Redis `SETNX` (`600s` TTL).                  |
| `POST /v1/sessions/:id/companion-token` | `"{}"` (handler ignores body)  | **Unauthorized Companion Token Minting**: `CompanionToken` never reads the request body. Under v1, replaying any prior `"{}"` signature (or any empty-body signature if sent with empty body) mints fresh 1-hour `role=companion` JWTs indefinitely for any active `sessionId` of that laptop (subject only to E2EE pairing). | **Critical** | Canonical string binds `POST` + exact `/v1/sessions/:id/companion-token` + `SHA256("{}")` + `tsMs` + single-use `nonce`; supplemented by `10/min/sessionID` rate limit. |
| `DELETE /v1/sessions/:id`               | Empty (`""`)                   | **Cross-Session Revocation / DoS**: Any captured empty-body signature from the victim laptop revokes arbitrary active sessions owned by that laptop, disconnecting legitimate mobile, extension, and companion connections.                                                                                                   | **High**     | Canonical string binds `DELETE` + exact `/v1/sessions/:id` + `tsMs` + single-use `nonce`.                                                                               |
| `POST /v1/sessions`                     | JSON `{laptopId, requestedAt}` | **Bounded Replay / Pending Session Flooding**: Within `Create`'s `±5m` `requestedAt` window (`sessions.go`), replaying a captured body + signature spawns unbounded pending sessions in Postgres and Redis (storage/quota exhaustion and pairing confusion).                                                                  | **Medium**   | Canonical string binds `POST` + `/v1/sessions` + `SHA256(body)` + `tsMs` + single-use `nonce` (replay immediately fails with `401 reused nonce`).                       |

---

## 3. One-Page Design Note: Laptop Request Signing v2 + M1

### 3.1 Trust Boundary

```text
+-------------------------------------------------------+       Untrusted Network       +-----------------------------------+
| Laptop Host (trusted local boundary)                  |       (TLS / Reverse Proxy)   | services/auth                     |
|  - VS Code Extension (KeyManager, authClient.ts)      |  =========================>   |  - Pre-auth IP Limiter (300/min)  |
|  - Companion Daemon (DaemonRelayManager.ts)           |   4 X-Laptop-* headers        |  - LaptopAuth (RSA + Redis SETNX) |
|  - Shared RSA-2048 identity:                          |   over HTTPS                  |  - Authed Limiter (60/min/laptop) |
|    ~/.codelink/laptop_identity.json (mode 0600)       |                               |  - SessionHandler                 |
+-------------------------------------------------------+                               +-----------------------------------+
```

The laptop processes hold an RSA-2048 PKCS#8 private key (`~/.codelink/laptop_identity.json`, persisted with `0600` permissions by `SessionManager.syncCompanionSession`). Everything past the local host boundary — including HTTP proxies, log aggregators, and network intermediaries — is untrusted to replay or tamper with requests.

### 3.2 Canonical v2 Wire Contract & Replay Invariants

- **Required Headers**:
  - `X-Laptop-Id`: Registered laptop ID (`lap_<uuid>`).
  - `X-Laptop-Sig`: Base64-encoded RSA PKCS#1 v1.5 SHA-256 signature over the canonical string.
  - `X-Laptop-Ts`: Client Unix epoch timestamp in milliseconds (positive integer string).
  - `X-Laptop-Nonce`: 32 hex characters (16 CSPRNG bytes), matched case-insensitively (`strings.ToLower(nonce)`) for Redis key normalization.
- **Canonical String (`BuildCanonicalRequestString`)**:

```text
UPPER(METHOD) + "\n" + ESCAPED_PATH + "\n" + TIMESTAMP_MS + "\n" + NONCE + "\n" + LOWER_HEX(SHA256(BODY))
```

Query parameters are excluded from `ESCAPED_PATH`, matching both `new URL(url).pathname` in TypeScript and `c.Request.URL.EscapedPath()` in Go.

- **Replay Window Invariant (`TTL = 2 × maxSkew`)**:
  1. **Clock skew**: `|serverNowMs - tsMs| <= 300_000` (`±300s`).
  2. **Nonce uniqueness**: `SETNX laptop_nonce:<laptopID>:<lower(nonce)> "1" EX 600`. Because `600s = 2 × 300s`, a nonce key cannot expire from Redis while its timestamp remains inside the `±300s` acceptance window (even when signed up to `300s` in the future).

### 3.3 Verification Order & Failure Semantics

`LaptopAuthWithClock` executes checks from cheapest/unauthenticated to stateful/cryptographic:

1. **Header presence & format**: Non-empty headers (`401 missing field`), `tsMs > 0` (`401 invalid timestamp`), `|now - tsMs| <= 300_000` (`401 timestamp expired`), 32-char hex `nonce` (`401 invalid nonce`).
2. **Bounded body read**: If `c.Request.Body == nil`, treat body as `[]byte{}`; otherwise wrap in `http.MaxBytesReader(..., 1<<20)` (`400 failed to read body`) and restore `c.Request.Body` for downstream handlers.
3. **Dependency availability (fail closed)**: If `laptopRepo == nil || nonceStore == nil`, abort with `503 Service Unavailable`.
4. **Laptop lookup**: `laptopRepo.GetByID(ctx, laptopID)`:
   - `errors.Is(err, repository.ErrLaptopNotFound)` -> `401 unknown laptop` (`reason: "laptop not found"`).
   - Any other error (e.g., transient Postgres outage) -> `503 laptop store unavailable`. Keeping `401 laptop not found` exclusive to `ErrLaptopNotFound` prevents `SessionManager.createSession()` from invoking `reRegister()` -> `resetIdentity()` and wiping a valid laptop keypair during temporary DB downtime.
5. **RSA signature verification**: Base64 decode `X-Laptop-Sig` and run `crypto.VerifyRequestSignature` (`401 bad signature` on failure). Verification runs **before** `ClaimNonce` so unauthenticated attackers with forged signatures cannot pollute Redis or burn victim nonces.
6. **Atomic nonce claim**: `nonceStore.ClaimNonce(ctx, nonceKey, 600s)`. Redis error -> fail closed `503 nonce store unavailable`; `!claimed` -> `401 reused nonce`.

### 3.4 Rejected Alternative: Short-Lived Bearer Tokens (JWT / Opaque Token Exchange)

We evaluated exchanging an RSA-signed login request for a short-lived bearer token (e.g., 5–15 minute JWT or opaque token) used as `Authorization: Bearer <tok>` on `/v1/sessions*`:

1. **Leaves a multi-minute replay window open**: Any bearer token leaked via crash dumps, proxy telemetry, or local interception grants unrestricted replay across **all** laptop endpoints (`GET /status`, `POST /companion-token`, `DELETE /sessions/:id`) for the entire TTL. Per-request v2 signatures bind each authorization strictly to **1 HTTP method, 1 path, 1 body SHA-256, and 1 single-use nonce** (zero replays after first claim).
2. **No meaningful store savings when revocable**: Prompt revocation on `codelink.resetIdentity` or compromise requires server-side state (Redis lookup per request for opaque tokens or blocklist checks for JWTs). Because `services/auth` already relies on Redis for session state, `SETNX` nonce claiming adds negligible overhead while eliminating the bearer replay window.
3. **Extra round-trip & multi-process coordination**: Both the VS Code extension and companion daemon (`DaemonRelayManager`) sign requests independently using the shared on-disk `~/.codelink/laptop_identity.json` without an IPC token-refresh broker. Stateless per-request signing avoids exchange round-trips, clock-skewed refresh races, and cross-process token cache locking.

### 3.5 Client Crypto Capabilities

| Package                     | Crypto Runtime / Libraries                                                                               | Role in Laptop Request Signing                                                                                                                                                                                               |
| --------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/vscode-extension` | Node `crypto` (`generateKeyPairSync`, `createHash('sha256')`, `createSign('SHA256')`, `randomBytes(16)`) | Generates RSA-2048 identity (`KeyManager.ts`) and signs all `LaptopAuth` calls (`authClient.ts`), rejecting unsupported non-string `BodyInit` inputs rather than silently hashing `""`.                                      |
| `packages/companion`        | Node `crypto` (`createHash`, `createSign`, `randomBytes(16)`)                                            | Reads shared `~/.codelink/laptop_identity.json` and signs `POST /v1/sessions/:id/companion-token` (`DaemonRelayManager.ts`).                                                                                                 |
| `packages/mobile`           | `@noble/ciphers` (`0.4.0`), `@noble/curves` (`1.4.0`), `@noble/hashes` (`1.4.0`), `expo-crypto`          | Used exclusively for X25519/BLAKE2b/XChaCha20-Poly1305 E2EE pairing and relay payloads. Mobile **never** holds a laptop RSA key and **never** calls any `LaptopAuth` route (calls only public `POST /v1/sessions/:id/join`). |

### 3.6 Backward Compatibility & Client Rebuild Posture

- **Pre-v2 clients**: Already rejected on `staging` (`a812248`, carrying `101342e`) with `401 missing field` when omitting `X-Laptop-Ts` or `X-Laptop-Nonce`.
- **v2 clients under M1**: M1 preserves the v2 headers, canonical string format, timestamp window, and nonce format verbatim. **Zero v2 client rebuild (extension, companion, or mobile) is required by M1.**
