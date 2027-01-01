# Apple Health → Training Database

Parse an Apple Health export into a SQLite database focused on running performance and recovery metrics.

## Layout

```
Health_Data/
├── apple_health_export/     # Apple Health ZIP contents (not in git)
├── data/                    # SQLite DB + summaries (not in git)
│   ├── training.db
│   └── summaries/
└── health_data/             # This repo — scripts only
    ├── run.py
    ├── parse/
    └── schema/
```

## Requirements

- Python 3.11+
- No third-party dependencies (stdlib only)

## Usage

1. Export your data from the Health app: **Profile → Export All Health Data**
2. Unzip into `../apple_health_export/` (sibling of this repo)
3. Run the importer from this directory:

```bash
python run.py
```

Paths default to `../apple_health_export` and `../data`. Override with `HEALTH_EXPORT_DIR` and `HEALTH_DATA_DIR` (the Coolify API import sets these automatically).

Options:

- `--fresh` — drop and recreate tables before import
- `--skip-routes` — skip GPX parsing (faster)
- `--weeks 4` — weeks of history in the JSON summary

## What gets imported

| Data | Source |
|------|--------|
| Workouts + statistics | `export.xml` |
| VO2 max, resting HR, HRV, weight | `export.xml` |
| Sleep segments | `export.xml` |
| Daily steps & active energy | aggregated from `export.xml` |
| Activity ring summaries | `export.xml` |
| GPS routes | `workout-routes/*.gpx` |

## Querying

Open `../data/training.db` with any SQLite client. Useful views:

- `v_workout_context` — workouts joined with daily recovery metrics
- `v_weekly_training` — weekly run volume

Training summaries for coaching review are written to `../data/summaries/`.

## Shoe mileage tracker

The dashboard Overview card (and Shoes tab) tracks miles on the current shoes.

- Roster: `dashboard/shoes.json` — add a new pair (`active: true`) and mark the previous pair `retired: true` with a `retired_date` when known. `model`, `color`, and `size` are optional so they can be filled in later. Do not put shipping addresses or payment details in this file. The current pair is ASICS, purchased 2026-08-01; the model is unknown and is not a Gel model. Colorway and size are unconfirmed.
- Photo: `dashboard/assets/` (kept in the repo; see attribution there). The Node server exposes that folder at `/dashboard/assets`. Do not guess a product photo for the current pair while the model is unknown. A stand-in product photo may be shown with `photo_stand_in: true` when a colorway is unconfirmed.
- Mileage is **recomputed from `training.db` on every** `python dashboard/build_dashboard.py` (and after `POST /api/import`). It sums `HKWorkoutActivityTypeRunning` and `HKWorkoutActivityTypeWalking` workouts with `distance_m > 0` on/after the pair’s `start_date` (and through `retired_date` when set). Golf, cycling, hiking, and other activities are not counted.
- The card uses a stacked bar: running + walking vs remaining life, scaled to the 500-mile upper estimate with marks at 300 (check) and 400 (typical).
- Lifespan: ASICS’ published guidance is replace every **300–500 miles** ([source](https://www.asics.com/us/en-us/blog/how-do-running-shoes-wear-over-time/)). The tracker uses **400** as the typical midpoint, 300 as “check for wear,” and 500 as the upper estimate. That is an estimate, not a guarantee.

## Deploy (dashboard + fitness API)

The Node app serves the static dashboard at `/` and a token-protected JSON API at `/api/*`. `training.db` is **not** in git — it lives on a Coolify persistent volume.

`railpack.json` forces provider `node` (Python is detected first because of `requirements.txt`) and installs **Node 22 + Python 3.12** so the importer can run in the same container. `nixpacks.toml` does the same for Nixpacks.

### Environment variables

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `API_TOKEN` | **Yes** for `/api/*` | unset | Bearer token. If missing, `/api/*` returns 503 (unless a valid `health_data_session` cookie is present when the password gate is on). |
| `HEALTH_DATA_PASSWORD` | No | unset | Shared password for the browser gate. **Unset = gate disabled** (dashboard stays open as today). Set in Coolify to lock Funnel `/`. |
| `SESSION_SECRET` | Recommended when gate is on | ephemeral | HMAC secret for the `health_data_session` cookie. If the gate is on and this is unset, the process signs cookies with an ephemeral key and logs a warning (sessions reset on restart). |
| `PORTFOLIO_URL` | No | `https://nates-portfolio.pages.dev` | Portfolio origin (trailing slash stripped). Login UI lives there; unauthenticated browsers are redirected back with `?app=health-data`. |
| `HEALTH_DATA_DIR` | Recommended | `/data` (Node) | Directory that contains `training.db` and the live `index.html` served at `/`. |
| `HEALTH_EXPORT_DIR` | Local importer only | `../apple_health_export` | Folder with `export.xml`. The API import sets this per job. |
| `BASE_PATH` | No | empty | Path prefix when served under a shared origin, e.g. `/training`. Empty = served at the root. |
| `PORT` | No | `3000` | Listen port. Binds `0.0.0.0`. |
| `PYTHON` | No | `python3` | Python binary for import + dashboard rebuild. |

Generate a token / session secret:

```bash
openssl rand -hex 32
```

### Shared-password gate (portfolio login)

Same contract as house-tracker. The login UI is on the portfolio (`PORTFOLIO_URL`); this app only verifies the password and sets a cookie.

If `HEALTH_DATA_PASSWORD` is **unset**, the gate is off and every HTML route works as before. Deploying this code does **not** lock anyone out until that env var is set in Coolify.

When the password **is** set:

| Request | Unauthenticated result |
| --- | --- |
| `/` and other non-API pages | `303` to `${PORTFOLIO_URL}/?app=health-data&next=<path>` |
| `/api/*` | `401` JSON `{ "error": "unauthorized" }` |
| `GET /health` | Always `200` (Coolify health checks) |
| `Authorization: Bearer <API_TOKEN>` | Allowed for pages and `/api` |
| Valid `health_data_session` cookie | Allowed for pages and `/api` |

Login contract (portfolio form POSTs here):

- `POST /auth/login` — `application/x-www-form-urlencoded` or JSON with `password` and optional `next` (same-origin path only; open redirects collapse to `/`).
- Correct password: sets `health_data_session` (`HttpOnly`, `SameSite=Lax`, `Path=/`, 90 days, `Secure` on HTTPS) and `303` to `next`.
- Wrong password: `303` to `${PORTFOLIO_URL}/apps/health-data?error=wrong-password`.
- Failed attempts: 5 per IP per 15 minutes → `429`.
- `GET /auth/logout` clears the cookie and `303`s to `${PORTFOLIO_URL}/?app=health-data`.

### Base path (shared origin, e.g. `/training`)

Set `BASE_PATH=/training` to serve the app under a path on a shared origin. Leave it unset (default) to serve at the root, as on the current `:8443` URL.

- The reverse proxy must **pass the prefix through unchanged** (do not strip `/training`). The app also honors `X-Forwarded-Prefix` when `BASE_PATH` is unset.
- Every route works under the prefix: `/training/`, `/training/health`, `/training/api/*` (including `/training/api/import`), `/training/dashboard/assets/*`, `/training/auth/login`, `/training/auth/logout`. The same routes also still answer without the prefix, so a container health check on `/health` keeps working.
- `GET /training` redirects (308) to `/training/` so relative asset URLs resolve under the prefix.
- With a base path, the "← Portfolio" link and the login/logout redirects go to the same-origin portfolio at `/` (absolute URLs built from `X-Forwarded-Proto` and `X-Forwarded-Host`). Without one, they keep using `PORTFOLIO_URL` (`https://nates-portfolio.pages.dev`).
- The session cookie is `health_data_session` with `Path` = `BASE_PATH` (`/` when empty). The old `hd_session` cookie is ignored and cleared on login/logout, so everyone logs in once after this change.
- Dashboard links, tabs, and the shoe photo use relative URLs, so the generated `index.html` works at either location.
- On startup the dashboard is rebuilt when `training.db` **or** a generator input (`dashboard/template.html`, `build_dashboard.py`, `queries.py`, `shoes.py`, `shoes.json`, `training_config.py`) is newer than `/data/index.html`, so template changes show up after a redeploy.

### Coolify (v4, Railpack)

1. Builder: **Railpack**. Start command stays `npm start` (from `railpack.json`). Port **3000**.
2. **Persistent storage:** add a volume and mount it at **`/data`**. That directory must be writable; the app stores `training.db`, live `index.html`, and `import-status.json` there.
3. **Environment variables** (runtime, not only build):
   - `API_TOKEN` = the token from `openssl rand -hex 32`
   - `HEALTH_DATA_DIR` = `/data`
   - Optional gate: `HEALTH_DATA_PASSWORD`, `SESSION_SECRET`, `PORTFOLIO_URL`
4. Health check path: `/health` (public, no token — keep this after enabling the gate). Startup regenerates `/data/index.html` from `training.db` in the background when the HTML is missing or older than the DB, so Coolify healthchecks stay fast across redeploys.
5. Redeploy after merge. First boot has no database until you upload an export (or copy an existing `training.db` onto the volume). If the volume already has a newer DB than the image's baked-in `index.html`, the next start rebuilds the live dashboard automatically.
6. Expose the app on Tailscale Funnel if you want a public HTTPS URL. With the gate unset, **`/` is not authenticated** — only `/api/*` requires the bearer token. Set `HEALTH_DATA_PASSWORD` (+ `SESSION_SECRET`) to require the portfolio login for the dashboard.

Python importer env vars (`HEALTH_EXPORT_DIR`, `HEALTH_DATA_DIR`) are also honored when you run `python run.py` locally.

### Display check

`scripts/check-display.mjs` (`npm run check:display`) opens every dashboard section at 320, 375, 390, 430 and 1280 px and fails on horizontal overflow (`scrollWidth` > viewport width). It also fails on header/tab tap targets under 44 px, overlapping tabs or shoe scale labels, and section content hidden under the sticky header. Pass `--unprefixed <url>` and/or `--prefixed <url>`; authenticate with `HEALTH_CHECK_TOKEN` (Bearer) or `HEALTH_CHECK_COOKIE`. It needs Playwright (`PLAYWRIGHT_MODULE` can point at an install).

### Local server

```bash
npm install
HEALTH_DATA_DIR=./data API_TOKEN=dev npm start
```

Open http://localhost:3000. `npm test` runs the API smoke tests against a synthetic fixture DB (no real health data). `npm run build` is a no-op.

### API (all `/api/*` routes)

Send `Authorization: Bearer $API_TOKEN`. Examples assume:

```bash
export HOST="https://your-funnel-host.example"
export API_TOKEN="…"   # same value as Coolify
```

**GET /health** (no token) — process liveness

```bash
curl -sS "$HOST/health"
```

```json
{"ok":true}
```

**GET /api/health** — DB path, Python version, last import

```bash
curl -sS -H "Authorization: Bearer $API_TOKEN" "$HOST/api/health"
```

```json
{
  "ok": true,
  "db": {"path": "/data/training.db", "exists": true},
  "python": "Python 3.12.x",
  "import": {"status": "idle"}
}
```

**GET /api/schema** — tables, views, and columns

```bash
curl -sS -H "Authorization: Bearer $API_TOKEN" "$HOST/api/schema"
```

```json
{
  "objects": [
    {"name": "workouts", "type": "table", "columns": [{"name": "id", "type": "TEXT"}]}
  ]
}
```

**GET /api/runs?since=YYYY-MM-DD&limit=50** — runs with distance, duration, pace, HR, elevation

```bash
curl -sS -H "Authorization: Bearer $API_TOKEN" "$HOST/api/runs?since=2026-01-01&limit=20"
```

```json
{
  "count": 1,
  "runs": [{
    "id": "run001",
    "local_date": "2026-01-10",
    "distance_m": 5000,
    "miles": 3.11,
    "duration_sec": 1920,
    "pace_min_per_mile": 10.3,
    "avg_hr": 148,
    "max_hr": 172,
    "elev_gain_m": 42.5
  }]
}
```

**GET /api/weekly** — `v_weekly_training`

```bash
curl -sS -H "Authorization: Bearer $API_TOKEN" "$HOST/api/weekly"
```

```json
{
  "count": 1,
  "weeks": [{
    "week": "2026-W01",
    "workout_count": 3,
    "run_count": 2,
    "run_distance_m": 13046.7,
    "run_miles": 8.11
  }]
}
```

**GET /api/daily?since=YYYY-MM-DD** — resting HR, HRV, VO2max, sleep, steps

```bash
curl -sS -H "Authorization: Bearer $API_TOKEN" "$HOST/api/daily?since=2026-01-01"
```

```json
{
  "count": 1,
  "days": [{
    "local_date": "2026-01-10",
    "resting_hr": 52,
    "hrv_sdnn": 46,
    "vo2_max": 48.2,
    "sleep_total_min": 430,
    "steps": 9800
  }]
}
```

**GET /api/workouts/:id** — one workout plus stats, metadata, route summary

```bash
curl -sS -H "Authorization: Bearer $API_TOKEN" "$HOST/api/workouts/run001"
```

**POST /api/query** — one read-only `SELECT` (row cap 200). Writes and multiple statements are rejected; the DB is also opened read-only.

```bash
curl -sS -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"sql":"SELECT local_date, distance_m FROM workouts ORDER BY start_at DESC"}' \
  "$HOST/api/query"
```

**POST /api/import** — upload an Apple Health export ZIP (up to ~500MB). Runs `python run.py --fresh` into `HEALTH_DATA_DIR`, then rebuilds `$HEALTH_DATA_DIR/index.html` (the live dashboard Coolify serves at `/`). Returns **202** and a job id; poll status (imports take several minutes on a full export).

```bash
# On a Mac, after Health.app → Profile → Export All Health Data
curl -X POST -H "Authorization: Bearer $API_TOKEN" \
  -F "file=@$HOME/Downloads/export.zip" \
  "$HOST/api/import"
```

Optional form field `skip_routes=true` skips GPX parsing (faster).

**GET /api/import** and **GET /api/import/:id** — job status (`queued` → `running` → `succeeded` / `failed`)

```bash
curl -sS -H "Authorization: Bearer $API_TOKEN" "$HOST/api/import"
```

Only one import runs at a time; a second POST returns 409. `/api/*` is rate-limited (stricter on query and import).
