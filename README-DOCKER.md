# CircleUp: Docker & DevOps Guide

CircleUp is a pnpm/Turborepo monorepo running PostgreSQL (with PostGIS), Redis, LiveKit, Floci (S3-compatible object storage), seven Node.js/gRPC microservices, a NestJS/ConnectRPC Gateway, and Next.js Web and Admin applications.

---

## 1. Prerequisites

- **Windows 10/11** with **PowerShell 5.1+** (or PowerShell 7+)
- **Docker Desktop** with Docker Compose v2+ (`docker compose version`)
- **Node.js 22+** and **pnpm 12.29.0** (for running host-side migrations, typechecks, and integration tests)

Verify prerequisites in PowerShell:

```powershell
docker --version
docker compose version
node --version
pnpm --version
```

---

## 2. Environment Setup

Copy `.env.example` to `.env` if you do not already have one, and set a strong `JWT_SECRET` (minimum 32 bytes):

```powershell
Copy-Item .env.example .env
```

Required variables in `.env`:

| Variable | Services | Description |
|---|---|---|
| `JWT_SECRET` | Core, Gateway | Required. Minimum 32-byte signing secret (no default in Compose) |
| `POSTGRES_PASSWORD` | Postgres | Password for `circleup_root` (default: `circleup_dev`) |
| `AWS_ACCESS_KEY_ID` | Floci, Media | S3-compatible access key (default: `circleup_dev`) |
| `AWS_SECRET_ACCESS_KEY` | Floci, Media | S3-compatible secret key (default: `circleup_dev_storage`) |
| `LIVEKIT_API_KEY` | Calls | LiveKit API key (default: `devkey`) |
| `LIVEKIT_API_SECRET` | Calls | LiveKit API secret (default: `secret`) |
| `GATEWAY_ALLOWED_ORIGINS` | Gateway | Comma-separated CORS origins (default: `http://localhost:3001,http://localhost:3002`) |

> [!CAUTION]
> Never commit `.env` or print secret values in logs or terminals.

---

## 3. Service Architecture & Ports

All containers communicate over the internal `private` Docker bridge network using service DNS names (`postgres`, `redis`, `livekit`, `floci`, `core`, `notifications`, `location`, `calls`, `expenses`, `events`, `media`, `gateway`).

| Service | Internal / Host Port | Protocol | Purpose |
|---|---:|---|---|
| `postgres` | `127.0.0.1:5432` | PostgreSQL (PostGIS 16-3.5) | Per-service databases (`core_db`, `notifications_db`, `location_db`, `calls_db`, `expenses_db`, `events_db`, `media_db`) |
| `redis` | `127.0.0.1:6379` | Redis 7.4 | Queues (BullMQ) and caching |
| `livekit` | `7880`, `7881/tcp`, `7882/udp` | HTTP/WS/RTC | Real-time audio/video calls |
| `floci` | `127.0.0.1:4566` (container `4566`) | HTTP (S3-compatible) | Media object storage (`circleup-media` bucket) |
| `core` | `127.0.0.1:50051` | gRPC | Auth, users, groups, rules, admin, guardian |
| `notifications` | `127.0.0.1:50053` | gRPC | Email, push, and notification preferences |
| `location` | `127.0.0.1:50054` | gRPC | Location sharing and pins (PostGIS) |
| `calls` | `127.0.0.1:50055` | gRPC | Call signaling and LiveKit token issuance |
| `expenses` | `127.0.0.1:50056` | gRPC | Group expense tracking and settlements |
| `media` | `127.0.0.1:50057` | gRPC | Media metadata + Python worker (`boto3`/`Pillow`) |
| `events` | `127.0.0.1:50058` | gRPC | Events, RSVPs, and polls |
| `gateway` | `127.0.0.1:3000` (HTTP), `127.0.0.1:50050` (gRPC) | HTTP / gRPC / gRPC-Web | Public API gateway |
| `web` | `127.0.0.1:3001` | HTTP (Next.js) | CircleUp Web application |
| `admin` | `127.0.0.1:3002` | HTTP (Next.js) | CircleUp Admin console |

---

## 4. Docker Build Instructions

Validate the Compose configuration first:

```powershell
docker compose config --quiet
```

Build all service and application images from the monorepo root:

```powershell
docker compose build
```

Build a single service (for example, `core` or `gateway`):

```powershell
docker compose build core
docker compose build gateway
```

---

## 5. Starting the Full Application

Start infrastructure first, run database migrations (see Section 6), and then start all application services:

```powershell
docker compose up -d postgres redis floci livekit
docker compose up -d --build
```

---

## 6. Database Migrations

On first startup, `infra/postgres/init.sql` creates all 7 service roles, databases, and enables the `postgis` extension in `location_db`.

Apply Prisma migrations for all 7 services against the running PostgreSQL container:

```powershell
$services = @(
  @{ filter = "@circleup/core";          url = "postgresql://core_app:core_dev@127.0.0.1:5432/core_db" },
  @{ filter = "@circleup/notifications"; url = "postgresql://notifications_app:notifications_dev@127.0.0.1:5432/notifications_db" },
  @{ filter = "@circleup/location";      url = "postgresql://location_app:location_dev@127.0.0.1:5432/location_db" },
  @{ filter = "@circleup/calls";         url = "postgresql://calls_app:calls_dev@127.0.0.1:5432/calls_db" },
  @{ filter = "@circleup/expenses";      url = "postgresql://expenses_app:expenses_dev@127.0.0.1:5432/expenses_db" },
  @{ filter = "@circleup/events";        url = "postgresql://events_app:events_dev@127.0.0.1:5432/events_db" },
  @{ filter = "@circleup/media";         url = "postgresql://media_app:media_dev@127.0.0.1:5432/media_db" }
)

foreach ($svc in $services) {
  $env:DATABASE_URL = $svc.url
  pnpm --filter $svc.filter db:migrate
  if ($LASTEXITCODE -ne 0) { throw "Migration failed for $($svc.filter)" }
}
Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue
```

---

## 7. Healthcheck Verification

Check container status and health:

```powershell
docker compose ps
docker compose ps --format "table {{.Name}}\t{{.Status}}"
```

Verify Gateway HTTP & Core gRPC health from PowerShell:

```powershell
Invoke-RestMethod -Uri "http://127.0.0.1:3000/api/v1/health"
Invoke-RestMethod -Uri "http://127.0.0.1:3000/api/v1/health/core"
```

Run the automated integration test suite against the running Compose stack:

```powershell
pnpm exec tsx --test tests/integration.test.ts
```

---

## 8. Logs & Troubleshooting

Follow logs for specific services:

```powershell
docker compose logs -f --tail=100 core gateway
docker compose logs -f --tail=100 media
```

Check why a container is unhealthy:

```powershell
docker inspect --format='{{json .State.Health}}' circleup-gateway-1
```

If `gateway` fails to start, verify all 7 backend gRPC services (`core`, `notifications`, `location`, `calls`, `expenses`, `events`, `media`) and `floci` are `healthy` first.

---

## 9. Stopping Services Safely & Data Persistence

Stop containers while **preserving** all persistent data (`postgres_data`, `redis_data`, `floci_data`):

```powershell
docker compose stop
```

Or remove stopped containers and networks while keeping volumes intact:

```powershell
docker compose down
```

> [!WARNING]
> **Never** run `docker compose down -v` or `docker volume prune` on an environment whose database or media storage you want to keep. Those commands permanently delete `postgres_data`, `redis_data`, and `floci_data`.

---

## 10. Development vs. Production Configuration

- **Development (local Docker Compose)**:
  - Host ports are bound to `127.0.0.1` (except LiveKit media ports and Floci).
  - `AUTH_COOKIE_SECURE=false` for local HTTP (`http://localhost:3001`, `http://localhost:3002`).
  - Default dev DB passwords (`*_dev`) and Floci credentials (`circleup_dev`) are used only for local containers.
- **Production**:
  - Supply strong, unique `JWT_SECRET`, `POSTGRES_PASSWORD`, per-service DB credentials, `LIVEKIT_API_KEY`/`LIVEKIT_API_SECRET`, and S3 credentials via a secrets manager.
  - Set `AUTH_COOKIE_SECURE=true` behind TLS/HTTPS termination and restrict `GATEWAY_ALLOWED_ORIGINS` to production domains.
  - Build `web` and `admin` images with `NEXT_PUBLIC_GRPC_URL` pointing to your public Gateway URL.
