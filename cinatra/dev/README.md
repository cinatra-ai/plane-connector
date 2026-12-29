# Development services

`cinatra/dev/services/compose.yml` starts Plane CE v1.3.1 for local work on this connector. It needs Docker, about 2 GB of free memory and a multi-GB image download on the first start. Every login in the file is a fixed development value, so never use it for production.

1. Start: `docker compose -f cinatra/dev/services/compose.yml up -d --wait`. Plane answers on `http://localhost:3400` and Plane's own MCP tools on `http://localhost:3450/mcp`. The demo setup of Cinatra (`make setup-demo`) starts the same file, because `package.json` names it in `cinatra.devServices`.
2. Sign in as `demo-admin@plane.localhost` with the password `Cinatra-demo-plane-0`. The one-shot service `plane-bootstrap` creates this administrator, the workspace `acme`, a project with three work items, and the access token of the MCP bridge. It runs at every start and leaves alone what you change or delete.
3. Stop: `docker compose -f cinatra/dev/services/compose.yml down`. Add `-v` to delete the data too.

At a development start Cinatra signs in with the same login, so the connector shows "Connected" by itself. It does not replace a saved connection to another Plane.

| Variable | Default | Meaning |
|---|---|---|
| `PLANE_DEV_HTTP_PORT` | `3400` | Port of Plane on this machine |
| `PLANE_DEV_MCP_PORT` | `3450` | Port of the MCP bridge on this machine |
| `CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__DEV_CONTAINER_PREFIX` | `cinatra-plane` | Start of every container name; Cinatra finds only names that start with `cinatra-` and have lower-case letters, digits and single hyphens |
| `PLANE_TAG` | the pinned release | Another Plane release |

The tool `list_projects` of the pinned MCP server asks for an address that Plane CE v1.3.1 does not have and answers 404; `retrieve_project` and the work-item tools work.

Cinatra's development setup finds the containers by the prefix and reads both ports from them. Set another prefix for Cinatra too, not only for Docker Compose. A connection that is already saved keeps its address: after a change of Plane's port, enter the new one on the setup page.
