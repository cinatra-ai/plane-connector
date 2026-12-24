# Plane

Mirrors cinatra agent-run triggers into [Plane](https://plane.so) work items (project management). A Plane outage never breaks a trigger — the connector is fail-open.

**Setup:** The connector requires a Plane base URL (e.g. `http://plane.example.com`), a workspace slug, a project id, and a user-level Plane API token (`plane_api_…`, minted in Plane under **Profile → API Tokens**). These are stored via the host connector-config store with the PAT encrypted at rest.

**Headless auto-connect:** the application reads these for the connector's headless first-run connect: `CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__PLANE_URL`, `CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__PLANE_ADMIN_EMAIL` and `CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__PLANE_ADMIN_PASSWORD` (required); `CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__PLANE_WORKSPACE_NAME`, `CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__PLANE_WORKSPACE_SLUG` and `CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__PLANE_PROJECT_ID` (optional). The development setup hook reads the same names, and `CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__PLANE_MCP_URL` for the optional Plane MCP bridge. The old unprefixed names are no longer read.

**Failure modes:** A missing or wrong token returns 401 (no header) or 403 (invalid key). A non-member workspace or unknown project id returns 403. Use `plane_status` (MCP) to probe the connection after setup.

**Development:** `pnpm test` runs the Vitest suite; `node extension-kind-gate.mjs` validates the extension manifest and README locally.

**Documentation:** the full integration hub lives at [docs.cinatra.ai/integrations/plane](https://docs.cinatra.ai/integrations/plane/). The same pages are in `docs/`.

## Development services

`cinatra/dev/services/compose.yml` starts Plane CE v1.3.1 for local work on this connector. It needs Docker, about 2 GB of free memory and a multi-GB image download on the first start. Every login in the file is a fixed development value, so never use it for production.

1. Start: `docker compose -f cinatra/dev/services/compose.yml up -d --wait`. Plane answers on `http://localhost:3400` and Plane's own MCP tools on `http://localhost:3450/mcp`. The demo setup of Cinatra (`make setup-demo`) starts the same file, because `package.json` names it in `cinatra.devServices`.
2. Sign in as `demo-admin@plane.localhost` with the password `Cinatra-demo-plane-0`. The one-shot service `plane-bootstrap` creates this administrator, the workspace `acme`, a project with three work items, and the access token of the MCP bridge. It runs at every start and leaves alone what you change or delete.
3. Stop: `docker compose -f cinatra/dev/services/compose.yml down`. Add `-v` to delete the data too.

At a development start Cinatra signs in with the same login, so the connector shows "Connected" by itself. It does not replace a saved connection to another Plane.

| Variable | Default | Meaning |
|---|---|---|
| `PLANE_DEV_HTTP_PORT` | `3400` | Port of Plane on this machine |
| `PLANE_DEV_MCP_PORT` | `3450` | Port of the MCP bridge on this machine |
| `PLANE_DEV_CONTAINER_PREFIX` | `cinatra-plane` | Start of every container name |
| `PLANE_TAG` | the pinned release | Another Plane release |

The tool `list_projects` of the pinned MCP server asks for an address that Plane CE v1.3.1 does not have and answers 404; `retrieve_project` and the work-item tools work.

Cinatra's development setup finds Plane by the container name `cinatra-plane-proxy-1` and the ports 3400 and 3450. With another prefix or port, enter the connection on the setup page. The Plane profile of the Cinatra repository uses the same names and ports, so run only one of the two at a time; each keeps its own data.

## Works with

- Self-hosted Plane CE (community stack, verified against v1.3.1)

## Capabilities

- ✓ Mirrors cinatra run triggers into Plane work items; day-level start and target dates (YYYY-MM-DD); never sends `due_date` (Plane silently drops it)
- ✓ Idempotent upserts keyed on `runId` — a timed-out first push is found and updated on retry; duplicate reconciliation is best-effort
- ✓ Encrypted PAT at rest (AES-256-GCM, host instance key); decrypted in-process only and sent as `X-API-Key`
- ✓ Read-back via `readTriggerTask`: reads pause/cron/schedule state from Plane; a clean 404 tears down the schedule; any other error fail-opens (trigger fires)
- ✓ MCP primitives: `plane_status` (health probe), `plane_instances_list`, `plane_projects_list`
