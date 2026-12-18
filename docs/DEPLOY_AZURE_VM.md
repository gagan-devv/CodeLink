# Deploying CodeLink on the Azure VM (`20.6.74.79`)

Single-VM production/staging deployment for Postgres, Redis, `auth`, and `relay` behind the host's existing Caddy reverse proxy.

## Placeholders

Substitute your own values throughout this runbook:

- `CODELINK_HOST` — SSH alias in `~/.ssh/config` pointing at `HostName 20.6.74.79` (for example `codelink-vm`).
- `AUTH_HOST` — Hostname whose DNS `A` record points to `20.6.74.79`.
- `RELAY_HOST` — Hostname whose DNS `A` record points to `20.6.74.79`.

---

## Step 1: Dedicated Non-Root User

Do not run the stack as `root`.

1. Connect to the VM as your initial admin user and create the `codelink` user:

   ```bash
   sudo adduser --disabled-password --gecos "" --shell /bin/bash codelink
   sudo usermod -aG docker codelink
   # Optional, only if codelink needs sudo for Caddy reloads or host maintenance:
   sudo usermod -aG sudo codelink
   ```

   _(If using rootless systemd user units instead of Docker Compose, place them under `~codelink/.config/systemd/user/` and run `sudo loginctl enable-linger codelink` so they survive logout.)_

2. Install your SSH public key for `codelink`:

   ```bash
   sudo install -d -m 700 -o codelink -g codelink /home/codelink/.ssh
   sudo cp ~/.ssh/authorized_keys /home/codelink/.ssh/authorized_keys
   sudo chown codelink:codelink /home/codelink/.ssh/authorized_keys
   sudo chmod 600 /home/codelink/.ssh/authorized_keys
   ```

3. Create `/opt/codelink` owned by `codelink` with no world-readable permissions:

   ```bash
   sudo mkdir -p /opt/codelink
   sudo chown codelink:codelink /opt/codelink
   sudo chmod 750 /opt/codelink
   ```

> **HARD STOP — Verify SSH login before touching `sshd_config`**
>
> Do **not** disable root SSH login (`PermitRootLogin no`) or password authentication (`PasswordAuthentication no`) until a fresh key-based login as `codelink` has succeeded in a **separate terminal session**:
>
> ```bash
> ssh "$CODELINK_HOST" 'hostname && id'
> ```
>
> Confirm that both the VM hostname and `uid=... (codelink)` appear in the output before making any `sshd_config` changes.

---

## Step 2: Firewall (Two Layers)

Both firewalls must allow ports **22**, **80**, and **443** (and nothing else):

1. **Host firewall (`ufw`)** — allow `22` **before** enabling `ufw`:

   ```bash
   sudo ufw allow 22/tcp
   sudo ufw allow 80/tcp
   sudo ufw allow 443/tcp
   sudo ufw status verbose
   sudo ufw enable
   ```

   If a `ufw` change ever locks you out, recover via **Azure Portal → Virtual Machine → Serial Console** or **Run Command** (`ufw allow 22/tcp`) rather than rebuilding the VM.

2. **Azure Network Security Group (NSG)** — the cloud firewall above `ufw`. Opening `443` in `ufw` does nothing if the NSG blocks it. Verify in Azure Portal that inbound rules on the VM's NIC/subnet NSG allow TCP `22`, `80`, and `443`. **Both layers (`ufw` and the Azure NSG) must allow each port.**

---

## Step 3: Survey the Machine Before Deploying

External observation on 17 Dec: port `80` responds with HTTP `308` to HTTPS and `Server: Caddy`; port `443` accepts TLS and returns an internal-error alert for unknown SNI.

Before deploying, record the current host state on the VM:

```bash
ss -ltnp
sudo systemctl status caddy --no-pager
caddy version
sudo cat /etc/caddy/Caddyfile
```

Record RAM, swap, disk, and CPU:

```bash
free -h
swapon --show
df -h
nproc
```

### Survey Log (recorded on `docusage-backend` / `20.6.74.79`, 17 Dec)

- **Listeners (`ss -ltnp`):** `0.0.0.0:22` (`sshd`), `0.0.0.0:80` & `0.0.0.0:443` (`docker-proxy` → `caddy` container), `0.0.0.0:8000` (`docker-proxy` → `docusage-backend-1`), `127.0.0.53:53` / `127.0.0.54:53` (`systemd-resolve`).
- **Caddy version & existing sites:** Not a host `systemd` unit—running as Docker container `caddy` (`caddy:2`, Caddy `v2.11.9`) on network `docusage_default` with `/home/gagan/docusage/Caddyfile` mounted at `/etc/caddy/Caddyfile`, serving `20-6-74-79.sslip.io { reverse_proxy backend:8000 }`.
- **CPU / RAM / Disk:** `2` vCPUs, `3.8Gi` RAM (`1.8Gi` used, `2.0Gi` available), `29G` root filesystem (`18G` free, `38%` used).
- **Swap:** Initially `0B`; created `/swapfile` (`2.0Gi`, persisted in `/etc/fstab`).

If `swapon --show` is empty on a 1 GB VM, create a 2 GB swap file so builds and Postgres/Redis do not trigger the OOM killer:

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

`infra/prod/docker-compose.yml` also caps Postgres (`256m`, `shared_buffers=64MB`, `max_connections=30`) and Redis (`192m`, `maxmemory 128mb`, `noeviction`).

---

## Step 4: DNS

Create two DNS `A` records pointing to `20.6.74.79`:

- `AUTH_HOST` → `20.6.74.79`
- `RELAY_HOST` → `20.6.74.79`

Caddy cannot issue TLS certificates until both `A` records resolve to `20.6.74.79`.

---

## Step 5: Secrets, PEM Injection, and Configuration

As `codelink`, clone the repository into `/opt/codelink`:

```bash
git clone <REPO_URL> /opt/codelink
cd /opt/codelink
```

### Generate Secrets

```bash
./scripts/gen-secrets.sh
```

This creates `infra/prod/secrets/auth_hmac_secret`, `auth_private_key.pem`, and `auth_public_key.pem` with mode `0600` (directory `0700`).

### Why PEM Keys Are Mounted and Exported via Entrypoint

`auth` and `relay` read `AUTH_PRIVATE_KEY_PEM` and `AUTH_PUBLIC_KEY_PEM` from environment variables rather than file paths. `infra/prod/docker-compose.yml` mounts each key read-only under `/run/secrets/` and exports it in the container `entrypoint` using `$$(cat ...)` (escaped `$$` so Compose does not interpolate it). The alternative—a YAML block scalar inside `docker-compose.yml`—embeds secret material directly in the Compose file and is therefore worse.

### Configure `.env`

```bash
cp infra/prod/.env.example infra/prod/.env
chmod 600 infra/prod/.env
```

Populate `infra/prod/.env`:

- `CODELINK_UID` / `CODELINK_GID` — output of `id -u codelink` and `id -g codelink`.
- `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_URL` — `postgres://<USER>:<PASS>@postgres:5432/<DB>?sslmode=disable`.
- `REDIS_URL` — `redis://redis:6379`.
- `AUTH_HMAC_SECRET` — contents of `infra/prod/secrets/auth_hmac_secret` (at least 32 bytes).
- `AUTH_PRIVATE_KEY_PEM` / `AUTH_PUBLIC_KEY_PEM` — leave empty (injected by container entrypoints).
- `AUTH_JWT_ISSUER` — e.g. `AUTH_HOST` (must match in both services).
- `RELAY_WSS_URL` — `wss://RELAY_HOST/ws`.
- `AUTH_ALLOWED_ORIGINS` — `https://codelink-mobile.pages.dev,https://staging.codelink-mobile.pages.dev` (comma-separated, exact origins, no trailing slash, no wildcard; invalid values prevent startup).
- `RELAY_ALLOWED_ORIGINS` — `https://codelink-mobile.pages.dev,https://staging.codelink-mobile.pages.dev,https://RELAY_HOST` (staging relay also needs its own host listed because the app connects with the relay host as `Origin`).

### Database Migrations

`auth` runs Goose migrations automatically on boot. A brand-new empty database requires no manual migration step; the database user must have DDL privileges, and a failed migration aborts startup rather than half-starting the service.

---

## Step 6: Start the Stack and Configure Caddy

### Decision: Reuse Existing Caddy Container

We **reuse the existing `caddy` Docker container** (`caddy:2` already owning `80` and `443`) rather than running a second Caddy container. `postgres` and `redis` publish no ports; `auth` (`8081`) and `relay` (`8082`) bind only to `127.0.0.1` on the host, and `caddy` is connected to the CodeLink Compose network (`docker network connect prod_default caddy`) so it proxies directly to `auth:8081` and `relay:8082` without exposing any backend ports publicly.

_(If you ever decide to replace the existing Caddy with a Compose proxy instead, stop and remove the `caddy` container first—never run two listeners on `80` or `443`.)_

1. Start the stack:

   ```bash
   cd /opt/codelink
   docker compose -f infra/prod/docker-compose.yml up -d --build
   docker compose -f infra/prod/docker-compose.yml ps
   ```

2. Connect the existing `caddy` container to the `prod_default` network and add two site blocks to `/home/gagan/docusage/Caddyfile` (preserving `20-6-74-79.sslip.io`):

   ```bash
   docker network connect prod_default caddy
   ```

   ```caddyfile
   AUTH_HOST {
       reverse_proxy auth:8081
   }

   RELAY_HOST {
       reverse_proxy relay:8082
   }
   ```

   Caddy handles WebSocket `Upgrade` headers automatically on `RELAY_HOST`; do not add any rewrite or header manipulation that strips `Upgrade` or `Connection`.

3. Validate and reload Caddy:

   ```bash
   docker exec caddy caddy validate --config /etc/caddy/Caddyfile
   docker exec caddy caddy reload --config /etc/caddy/Caddyfile
   ```

4. Verify the deployment:

   ```bash
   ./scripts/verify-deploy.sh "https://AUTH_HOST" "https://RELAY_HOST" "https://codelink-mobile.pages.dev"
   ```

---

## Step 7: Operations

### Sizing

`relay` memory grows with concurrent sessions, and its concurrent socket count is bounded by the `nofile` limit (`65536` in `infra/prod/docker-compose.yml`), not by RAM alone. This single VM is fine for your own testing and is **not** sized for a class.

### Backups

Add a nightly `pg_dump` to a directory outside the Docker volume (for example `/var/backups/codelink` owned by `codelink`, mode `0700`):

```bash
sudo install -d -m 700 -o codelink -g codelink /var/backups/codelink
```

Add to `codelink`'s crontab (`crontab -e`):

```cron
15 3 * * * docker compose -f /opt/codelink/infra/prod/docker-compose.yml exec -T postgres pg_dump -U codelink -Fc codelink > /var/backups/codelink/codelink-$(date +\%F).dump && find /var/backups/codelink -type f -name 'codelink-*.dump' -mtime +14 -delete
```

**Note:** An on-box backup on a single VM is not a real backup—if the VM or its disk is lost, the local dumps are lost with it. Copy dumps off-box if data durability matters.

### Upgrades

```bash
cd /opt/codelink
git pull
docker compose -f infra/prod/docker-compose.yml build
docker compose -f infra/prod/docker-compose.yml up -d
```

Afterwards, check:

```bash
docker compose -f infra/prod/docker-compose.yml ps
docker compose -f infra/prod/docker-compose.yml logs --tail=50 auth relay
./scripts/verify-deploy.sh "https://AUTH_HOST" "https://RELAY_HOST" "https://codelink-mobile.pages.dev"
```

---

## Step 8: Client Follow-Through (In Order)

Once the backend is live and `verify-deploy.sh` passes:

1. **Web app (Cloudflare Pages):** Re-export the web app with the new `AUTH_HOST` / `RELAY_HOST` URLs baked in and redeploy it to Cloudflare Pages.
2. **Mobile APK:** Rebuild the APK, because `packages/mobile/eas.json` still bakes the dead Railway hosts.
3. **VS Code extension:** Re-pair the laptop, because the extension resets its identity when `authServiceUrl` changes.
