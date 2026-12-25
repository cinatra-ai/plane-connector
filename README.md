# Plane

Mirrors cinatra agent-run triggers into [Plane](https://plane.so) work items (project management). A Plane outage never breaks a trigger — the connector is fail-open.

**Setup:** The connector requires a Plane base URL (e.g. `http://plane.example.com`), a workspace slug, a project id, and a user-level Plane API token (`plane_api_…`, minted in Plane under **Profile → API Tokens**). These are stored via the host connector-config store with the PAT encrypted at rest.

**Headless auto-connect:** the application reads these for the connector's headless first-run connect: `CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__PLANE_URL`, `CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__PLANE_ADMIN_EMAIL` and `CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__PLANE_ADMIN_PASSWORD` (required); `CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__PLANE_WORKSPACE_NAME`, `CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__PLANE_WORKSPACE_SLUG` and `CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__PLANE_PROJECT_ID` (optional). The development setup hook reads the same names, and `CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__PLANE_MCP_URL` for the optional Plane MCP bridge. The old unprefixed names are no longer read.

**Failure modes:** A missing or wrong token returns 401 (no header) or 403 (invalid key). A non-member workspace or unknown project id returns 403. Use `plane_status` (MCP) to probe the connection after setup.

**Development:** `pnpm test` runs the Vitest suite; `node extension-kind-gate.mjs` validates the extension manifest and README locally. See `cinatra/dev/`.

**Documentation:** the full integration hub lives at [docs.cinatra.ai/integrations/plane](https://docs.cinatra.ai/integrations/plane/). The same pages are in `docs/`.

## Works with

- Self-hosted Plane CE (community stack, verified against v1.3.1)

## Capabilities

- ✓ Mirrors cinatra run triggers into Plane work items; day-level start and target dates (YYYY-MM-DD); never sends `due_date` (Plane silently drops it)
- ✓ Idempotent upserts keyed on `runId` — a timed-out first push is found and updated on retry; duplicate reconciliation is best-effort
- ✓ Encrypted PAT at rest (AES-256-GCM, host instance key); decrypted in-process only and sent as `X-API-Key`
- ✓ Read-back via `readTriggerTask`: reads pause/cron/schedule state from Plane; a clean 404 tears down the schedule; any other error fail-opens (trigger fires)
- ✓ MCP primitives: `plane_status` (health probe), `plane_instances_list`, `plane_projects_list`
- ✓ Work-item tools for agents: `plane_work_item_create`, `plane_work_items_list`, `plane_work_item_update` (only the given fields: title, start date, due date), `plane_work_item_comment_add`, `plane_work_item_close`. The text and the dependencies of a work item are changed in Plane itself.
