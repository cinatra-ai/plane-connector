# MCP bridge for the development services of this connector.
#
# Plane's own MCP server (makeplane/plane-mcp-server) keeps the access token on
# the server side only in its `stdio` transport. Its `http` transport is the
# multi-tenant server, which wants a login with every request. The bridge
# therefore runs the stdio server behind mcp-proxy, which serves the MCP
# Streamable HTTP transport at `/mcp`. The connector dials it without a login
# and the bridge holds the token.
#
# Release 0.2.11 of the server, bound by digest. Its tools and the Plane API
# they call belong to one Plane version. At a version change:
#   docker buildx imagetools inspect makeplane/plane-mcp-server:<tag>
FROM makeplane/plane-mcp-server@sha256:1feb49a963de0e3e3a2178cd86c4b388c19ef7fddfd15a95f81f6bd71cb7a95e

# The base is python:3.11-slim with `uv` and the `plane_mcp` package. Add the
# proxy, at a fixed version.
USER root
RUN uv pip install --system --no-cache "mcp-proxy==0.12.0"

EXPOSE 8211

# ../compose.yml holds the start command, because the token comes from its volume.
