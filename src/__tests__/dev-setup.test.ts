// Connector-owned dev-setup hook — Plane row-wiring discipline
// (cinatra#976 relocation; cinatra#1238 demo auto-connect, owner ruling
// 2026-07-23 (groganz)): wire an enabled `external_mcp_servers` row ONLY when a
// real Plane MCP bridge answers the MCP Streamable-HTTP handshake with a Plane
// tool; never mint/attach a Nango bearer (Plane uses X-API-Key — the row's auth
// is null and the bridge holds the PAT server-side).

import { describe, expect, it, vi, afterEach } from "vitest";

import { _resetPlaneDepsForTests, registerPlaneConnector } from "../deps";
import { SUPPORTED_PLANE_VERSIONS } from "../plane-provision";
import { autoConnectPlaneConfig, autoSetupLocalPlane, probePlaneMcpBridge, runDevSetup, DEV_LOGIN, LOCAL_PLANE, type PlaneDevSetupDeps } from "../dev-setup";

function makeDeps(): { deps: PlaneDevSetupDeps; upsertServer: ReturnType<typeof vi.fn>; getServerById: ReturnType<typeof vi.fn>; log: ReturnType<typeof vi.fn> } {
  const upsertServer = vi.fn();
  const getServerById = vi.fn(() => null);
  const log = vi.fn();
  const deps: PlaneDevSetupDeps = {
    registry: { getServerById, upsertServer },
    helpers: {
      probeDockerContainer: vi.fn(() => true),
      probeHttp: vi.fn(() => true),
      probeHttpReachableWithRetry: vi.fn(async () => true),
      dockerExecCapture: vi.fn(() => ({ code: 0, out: "" })),
      isLocalhostUrl: vi.fn(() => true),
      trimTrailingSlashes: (s: string) => s,
    },
    log,
  };
  return { deps, upsertServer, getServerById, log };
}

/** Read the JSON-RPC method off a mocked fetch request init. */
function methodOf(init: RequestInit | undefined): string {
  try {
    return (JSON.parse(String(init?.body ?? "{}")) as { method?: string }).method ?? "";
  } catch {
    return "";
  }
}

/**
 * A fake MCP Streamable-HTTP bridge: answers `initialize` (pins a session id),
 * swallows `notifications/initialized` with a 202, and returns `tools/list`. The
 * body encoding is JSON by default, or SSE (`text/event-stream`) when `sse` is
 * set — the probe must handle both.
 */
function mockMcpBridge(tools: string[], opts: { sse?: boolean; sessionId?: string } = {}): typeof fetch {
  const sessionId = opts.sessionId ?? "sess-abc";
  const encode = (envelope: unknown): { body: string; contentType: string } =>
    opts.sse
      ? { body: `event: message\ndata: ${JSON.stringify(envelope)}\n\n`, contentType: "text/event-stream" }
      : { body: JSON.stringify(envelope), contentType: "application/json" };
  return vi.fn(async (_url: string, init?: RequestInit) => {
    const method = methodOf(init);
    if (method === "initialize") {
      const { body, contentType } = encode({
        jsonrpc: "2.0",
        id: 1,
        result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "plane", version: "1" } },
      });
      return new Response(body, { status: 200, headers: { "content-type": contentType, "mcp-session-id": sessionId } });
    }
    if (method === "notifications/initialized") {
      return new Response("", { status: 202 });
    }
    if (method === "tools/list") {
      const { body, contentType } = encode({
        jsonrpc: "2.0",
        id: 2,
        result: { tools: tools.map((name) => ({ name })) },
      });
      return new Response(body, { status: 200, headers: { "content-type": contentType } });
    }
    return new Response("", { status: 400 });
  }) as unknown as typeof fetch;
}

const originalFetch = global.fetch;
const originalEnv = { ...process.env };

afterEach(() => {
  global.fetch = originalFetch;
  process.env = { ...originalEnv };
  _resetPlaneDepsForTests();
  vi.restoreAllMocks();
});

describe("probePlaneMcpBridge (MCP Streamable-HTTP handshake)", () => {
  it("returns the tool count when the bridge answers the handshake with an expected Plane tool", async () => {
    global.fetch = mockMcpBridge(["list_projects", "create_work_item"]);
    expect(await probePlaneMcpBridge("http://localhost:9999/mcp")).toBe(2);
  });

  it("handles an SSE (text/event-stream) response body", async () => {
    global.fetch = mockMcpBridge(["list_projects", "list_work_items", "update_work_item"], { sse: true });
    expect(await probePlaneMcpBridge("http://localhost:9999/mcp")).toBe(3);
  });

  it("id-matches: an SSE tools/list stream with an unrelated envelope before the real one picks the id-2 response", async () => {
    // The tools/list response frame is preceded by an unrelated (wrong-id)
    // result envelope; the probe must select the id:2 tools/list envelope.
    global.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const method = methodOf(init);
      if (method === "initialize") {
        return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: {} } })}\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream", "mcp-session-id": "s1" },
        });
      }
      if (method === "notifications/initialized") return new Response("", { status: 202 });
      if (method === "tools/list") {
        const noise = JSON.stringify({ jsonrpc: "2.0", id: 99, result: { unrelated: true } });
        const real = JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "list_projects" }, { name: "create_work_item" }] } });
        return new Response(`event: message\ndata: ${noise}\n\nevent: message\ndata: ${real}\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response("", { status: 400 });
    }) as unknown as typeof fetch;
    expect(await probePlaneMcpBridge("http://localhost:9999/mcp")).toBe(2);
  });

  it("carries the pinned Mcp-Session-Id from initialize onto tools/list", async () => {
    const fetchMock = mockMcpBridge(["list_projects"], { sessionId: "sess-xyz" });
    global.fetch = fetchMock;
    await probePlaneMcpBridge("http://localhost:9999/mcp");
    // The tools/list call (3rd fetch) must echo the session id initialize pinned.
    const calls = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls;
    const toolsListCall = calls.find(([, init]) => methodOf(init as RequestInit) === "tools/list");
    expect(toolsListCall).toBeDefined();
    const headers = (toolsListCall?.[1] as RequestInit)?.headers as Record<string, string>;
    expect(headers["Mcp-Session-Id"]).toBe("sess-xyz");
  });

  it("returns null when no expected Plane tool is present (guards against a non-Plane MCP server)", async () => {
    global.fetch = mockMcpBridge(["unrelated_tool"]);
    expect(await probePlaneMcpBridge("http://localhost:9999/mcp")).toBeNull();
  });

  it("returns null when initialize fails (not an MCP server)", async () => {
    global.fetch = vi.fn(async () => new Response("", { status: 500 })) as unknown as typeof fetch;
    expect(await probePlaneMcpBridge("http://localhost:9999/mcp")).toBeNull();
  });

  it("returns null when initialize 200s but carries no result envelope", async () => {
    global.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "nope" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ) as unknown as typeof fetch;
    expect(await probePlaneMcpBridge("http://localhost:9999/mcp")).toBeNull();
  });

  it("returns null on a network error", async () => {
    global.fetch = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    expect(await probePlaneMcpBridge("http://localhost:9999/mcp")).toBeNull();
  });
});

describe("autoConnectPlaneConfig (facet 1 — headless demo auto-connect, never-throw)", () => {
  it("plain dev boot (no override set) → soft no-op, logs the skip, never throws", async () => {
    const log = vi.fn();
    await expect(autoConnectPlaneConfig(log)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/auto-connect: skipped/));
  });

  it("signs in at the base URL and with the admin creds the host's override road gives", async () => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    const signIns: string[] = [];
    global.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "http://plane.override.test/api/instances/") return json({ instance: { current_version: SUPPORTED_PLANE_VERSIONS[0] } });
      if (url === "http://plane.override.test/auth/get-csrf-token/") return json({ csrf_token: "csrf-1" });
      if (url === "http://plane.override.test/api/instances/admins/sign-up/") return json({});
      if (url === "http://plane.override.test/auth/sign-in/") {
        signIns.push(String(init?.body));
        // A refused sign-in ends the run here; what reached it is what this test reads.
        return new Response("", { status: 401 });
      }
      throw new Error(`unexpected request: ${url}`);
    }) as unknown as typeof fetch;
    registerPlaneConnector({
      secretsCodec: { encryptSecret: () => ({ ciphertext: "", iv: "" }), decryptSecret: () => "" },
      loadInstanceConfig: async () => null,
      saveInstanceConfig: async () => {},
      resolveEnvOverrides: () => ({
        baseUrl: "http://plane.override.test",
        adminEmail: "admin@plane.localhost",
        adminPassword: "dev-only-not-a-real-secret",
      }),
    });
    await expect(autoConnectPlaneConfig(vi.fn())).resolves.toBeUndefined();
    expect(signIns).toHaveLength(1);
    expect(Object.fromEntries(new URLSearchParams(signIns[0]))).toEqual({
      email: "admin@plane.localhost",
      password: "dev-only-not-a-real-secret",
    });
  });
});

describe("runDevSetup (the connector's own development services)", () => {
  const ANOTHER = { instanceId: "i", baseUrl: "https://plane.example", workspaceSlug: "w", projectId: "p" };

  /** Plane at the configured address with its two projects; records the sign-ins and the saved config. */
  async function start(opts: {
    running?: boolean;
    domain?: { code: number; out: string };
    overrides?: Record<string, string>;
    throws?: boolean;
    saved?: typeof ANOTHER;
  }) {
    const resolveEnvOverrides = vi.fn((_packageName: string) => {
      if (opts.throws) throw new Error("private host error");
      return opts.overrides ?? {};
    });
    const signIns: { url: string; email: string | null; password: string | null }[] = [];
    const bridge = mockMcpBridge(["create_work_item"]);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    global.fetch = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (new URL(url).pathname === "/mcp") return bridge(url, init);
      const route = new URL(url).pathname;
      if (url.startsWith(ANOTHER.baseUrl)) return json({}, 401);
      if (route === "/api/instances/") return json({ instance: { current_version: SUPPORTED_PLANE_VERSIONS[0] } });
      if (route === "/auth/get-csrf-token/") return json({ csrf_token: "c" });
      if (route === "/auth/sign-in/") {
        const form = new URLSearchParams(String(init?.body));
        signIns.push({ url, email: form.get("email"), password: form.get("password") });
      }
      if (route === "/api/workspaces/acme/projects/") {
        return json([{ id: "of-plane", identifier: "PDP" }, { id: "demo", identifier: "DEMO" }]);
      }
      if (route === "/api/users/api-tokens/") return json({ token: "minted" }, 201);
      return json({ results: [] });
    }) as unknown as typeof fetch;
    const save = vi.fn(async (_config: unknown) => {});
    registerPlaneConnector({
      secretsCodec: { encryptSecret: () => ({ ciphertext: "", iv: "" }), decryptSecret: () => "old" },
      loadInstanceConfig: async () =>
        opts.saved ? { ...opts.saved, encryptedPat: { ciphertext: "", iv: "" }, updatedAt: "" } : null,
      saveInstanceConfig: save,
      resolveEnvOverrides,
    });
    const { deps, upsertServer } = makeDeps();
    vi.mocked(deps.helpers.probeDockerContainer).mockReturnValue(opts.running ?? true);
    // The host joins the two output streams with a line break.
    vi.mocked(deps.helpers.dockerExecCapture).mockReturnValue(opts.domain ?? { code: 0, out: "localhost:3400\n\n" });
    const result = await runDevSetup({
      capabilities: {
        resolveProviders: (id: string) =>
          id === "@cinatra-ai/host:connector-config"
            ? [{ packageName: "host", impl: { resolveEnvOverrides } }]
            : id === "@cinatra-ai/host:external-mcp-registry" ? [{ packageName: "host", impl: deps.registry }] : [],
      },
      helpers: deps.helpers,
      log: deps.log,
    } as unknown as Parameters<typeof runDevSetup>[0]);
    expect(resolveEnvOverrides).toHaveBeenCalledWith("@cinatra-ai/plane-connector");
    return { result, signIns, save, upsertServer, helpers: deps.helpers, log: deps.log };
  }

  it("uses the Compose prefix and ports for the proxy, login, saved config and bridge", async () => {
    const { result, signIns, save, upsertServer, helpers, log } = await start({
      overrides: { devContainerPrefix: "alternate", devHttpPort: "9180", devMcpPort: "9190" },
      domain: { code: 0, out: "localhost:9180" },
    });
    const baseUrl = "http://localhost:9180";
    const serverUrl = "http://localhost:9190/mcp";
    expect(result).toMatchObject({ status: "created", siteUrl: baseUrl });
    expect(helpers.probeDockerContainer).toHaveBeenCalledWith("alternate-proxy-1");
    expect(helpers.dockerExecCapture).toHaveBeenCalledWith("alternate-proxy-1", ["printenv", "APP_DOMAIN"]);
    expect(helpers.probeHttpReachableWithRetry).toHaveBeenCalledWith(baseUrl + LOCAL_PLANE.healthPath);
    expect(signIns.map(({ url }) => url)).toEqual([baseUrl + "/auth/sign-in/"]);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ baseUrl }));
    expect(global.fetch).toHaveBeenCalledWith(serverUrl, expect.anything());
    expect(upsertServer).toHaveBeenCalledWith(expect.objectContaining({ serverUrl }));
    const calls = [helpers.probeDockerContainer, helpers.dockerExecCapture, helpers.probeHttpReachableWithRetry,
      global.fetch, save, upsertServer, log].map((fn) => JSON.stringify(vi.mocked(fn).mock.calls)).join("\n");
    expect(calls).not.toContain(LOCAL_PLANE.containerName);
    expect(calls).not.toContain(LOCAL_PLANE.serverUrl);
    expect(calls).not.toContain(LOCAL_PLANE.mcpUrl);
  });

  it("withholds the login when APP_DOMAIN still advertises the default port", async () => {
    const { signIns, save } = await start({ overrides: { devHttpPort: "9180" } });
    expect(signIns).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });

  it.each(["empty", "throwing"])("uses defaults when the resolver is %s", async (mode) => {
    const { result, helpers, upsertServer, log } = await start({
      throws: mode === "throwing",
      overrides: { devContainerPrefix: "", devHttpPort: "", devMcpPort: "" },
    });
    expect(result).toMatchObject({ status: "created", siteUrl: LOCAL_PLANE.serverUrl });
    expect(helpers.probeDockerContainer).toHaveBeenCalledWith(LOCAL_PLANE.containerName);
    expect(upsertServer).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: LOCAL_PLANE.mcpUrl }));
    expect(vi.mocked(log).mock.calls.flat().join("\n")).not.toContain("private host error");
  });

  it("an invalid HTTP port is skipped before probing", async () => {
    const { result, helpers } = await start({ overrides: { devHttpPort: "65536" } });
    expect(result).toEqual({ status: "skipped", reason: "Invalid port for CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__DEV_HTTP_PORT" });
    expect(helpers.probeDockerContainer).not.toHaveBeenCalled();
    expect(helpers.dockerExecCapture).not.toHaveBeenCalled();
    expect(helpers.probeHttpReachableWithRetry).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  // Breaks if a port of the demo Plane stops a connection to a Plane that was given by address.
  it("an invalid HTTP port does not stop the connection to a declared Plane", async () => {
    const given = { baseUrl: "http://plane.given.test", workspaceSlug: "acme", projectId: "demo" };
    const admin = { adminEmail: "a@given.test", adminPassword: "given" };
    const { result, signIns, save, upsertServer, helpers } = await start({ overrides: { devHttpPort: "65536", ...given, ...admin } });
    expect(result).toEqual({ status: "skipped", reason: "Invalid port for CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__DEV_HTTP_PORT" });
    expect(signIns).toEqual([{ url: given.baseUrl + "/auth/sign-in/", email: admin.adminEmail, password: admin.adminPassword }]);
    expect(save).toHaveBeenCalledWith(expect.objectContaining(given));
    expect(upsertServer).not.toHaveBeenCalled();
    expect(helpers.probeDockerContainer).not.toHaveBeenCalled();
  });

  // Breaks if the port of the bridge decides whether Plane itself is connected.
  it("an invalid MCP port skips only the bridge: Plane is connected", async () => {
    const { result, signIns, save, upsertServer } = await start({ overrides: { devMcpPort: "1.5" } });
    expect(result).toEqual({ status: "skipped", reason: "Invalid port for CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__DEV_MCP_PORT" });
    expect(signIns.map(({ url }) => url)).toEqual([LOCAL_PLANE.serverUrl + "/auth/sign-in/"]);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: LOCAL_PLANE.serverUrl }));
    expect(upsertServer).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalledWith(expect.stringContaining("/mcp"), expect.anything());
  });

  it("connects by itself: signs in with the fixed login, saves the demo project, wires the bridge", async () => {
    const { result, signIns, save, upsertServer } = await start({});
    expect(signIns).toEqual([
      { url: `${LOCAL_PLANE.serverUrl}/auth/sign-in/`, email: DEV_LOGIN.adminEmail, password: DEV_LOGIN.adminPassword },
    ]);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: LOCAL_PLANE.serverUrl, workspaceSlug: "acme", projectId: "demo" }),
    );
    expect(result.status).toBe("created");
    expect(upsertServer).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: LOCAL_PLANE.mcpUrl }));
  });

  it("keeps the fixed login to itself when the container does not run", async () => {
    const { signIns, save } = await start({ running: false });
    expect(signIns).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });

  it.each([
    ["is published on another port", { code: 0, out: "localhost:3999\n\n" }],
    ["does not tell its port", { code: 1, out: "\n" }],
  ])("sends nothing to the Plane at the default address when our container %s", async (_name, domain) => {
    const { signIns, save } = await start({ domain });
    expect(signIns).toEqual([]);
    expect(save).not.toHaveBeenCalled();
    const asked = vi.mocked(global.fetch).mock.calls.map(([url]) => String(url));
    expect(asked.filter((url) => url.startsWith(LOCAL_PLANE.serverUrl))).toEqual([]);
  });

  it("never sends the fixed login to an address from an override", async () => {
    const { signIns, save } = await start({ overrides: { baseUrl: "http://plane.override.test" } });
    expect(signIns).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });

  it("does not replace a saved connection to another Plane, also when its token is refused", async () => {
    const { signIns, save } = await start({ saved: ANOTHER });
    expect(signIns).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });
});

describe("runDevSetup (the MCP bridge URL comes from the host)", () => {
  // The port is only the fallback for the address, so a broken one does not matter here.
  it.each(["9190", "not-a-port"])("wires the row at the URL the host resolves and ignores the old process variable (port %s)", async (devMcpPort) => {
    process.env.PLANE_MCP_URL = "http://plane.process.test/mcp";
    global.fetch = mockMcpBridge(["list_projects"]);
    const { deps, upsertServer } = makeDeps();
    const resolveEnvOverrides = vi.fn((_pkg: string) => ({ mcpUrl: "http://plane.override.test/mcp", devMcpPort }));
    const impls: Record<string, unknown> = {
      "@cinatra-ai/host:external-mcp-registry": deps.registry,
      "@cinatra-ai/host:connector-config": { resolveEnvOverrides },
    };
    const ctx = {
      capabilities: {
        resolveProviders: (id: string) => (impls[id] ? [{ packageName: "host", impl: impls[id] }] : []),
      },
      helpers: deps.helpers,
      log: deps.log,
    } as unknown as Parameters<typeof runDevSetup>[0];

    const r = await runDevSetup(ctx);

    expect(r.status).toBe("created");
    expect(resolveEnvOverrides).toHaveBeenCalledWith("@cinatra-ai/plane-connector");
    expect(upsertServer).toHaveBeenCalledWith(
      expect.objectContaining({ serverUrl: "http://plane.override.test/mcp" }),
    );
  });

  it("a host that throws on the overrides is a soft skip, never a rejection", async () => {
    const { deps, upsertServer, log } = makeDeps();
    const impls: Record<string, unknown> = {
      "@cinatra-ai/host:external-mcp-registry": deps.registry,
      "@cinatra-ai/host:connector-config": {
        resolveEnvOverrides: () => {
          throw new Error("text-of-the-host-error");
        },
      },
    };
    const ctx = {
      capabilities: {
        resolveProviders: (id: string) => (impls[id] ? [{ packageName: "host", impl: impls[id] }] : []),
      },
      helpers: deps.helpers,
      log: deps.log,
    } as unknown as Parameters<typeof runDevSetup>[0];

    const r = await runDevSetup(ctx);

    expect(r.status).toBe("skipped");
    expect(upsertServer).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join("\n")).not.toContain("text-of-the-host-error");
  });
});

describe("autoSetupLocalPlane", () => {
  it("container down → skipped with a hint at the connector's own compose file", async () => {
    const { deps } = makeDeps();
    (deps.helpers.probeDockerContainer as ReturnType<typeof vi.fn>).mockReturnValueOnce(false);

    const r = await autoSetupLocalPlane(deps);

    expect(r.status).toBe("skipped");
    if (r.status !== "skipped") throw new Error("expected skipped");
    expect(r.reason).toContain("cinatra/dev/services/compose.yml in the plane-connector folder");
    expect(r.reason).not.toContain("--profile");
  });

  it("no bridge at the default address → skipped, no row written, one-time hint logged", async () => {
    global.fetch = vi.fn(async () => new Response("", { status: 500 })) as unknown as typeof fetch;
    const { deps, upsertServer, log } = makeDeps();

    const r = await autoSetupLocalPlane(deps);

    expect(r.status).toBe("skipped");
    expect(upsertServer).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledWith(LOCAL_PLANE.mcpUrl, expect.anything());
    const hint = log.mock.calls.flat().join("\n");
    expect(hint).toContain("plane-mcp of cinatra/dev/services/compose.yml in the plane-connector folder");
    expect(hint).not.toContain("--profile");
  });

  it.each([
    ["the bridge does not answer", false, false],
    ["the row is written", true, false],
    ["the store refuses the row", true, true],
  ])("an address that carries a credential is in no message: %s", async (_name, answers, refuses) => {
    const mcpUrl = "http://user:secret-in-url@bridge.test/mcp?token=secret-in-url";
    global.fetch = answers
      ? mockMcpBridge(["list_projects"])
      : (vi.fn(async () => new Response("", { status: 500 })) as unknown as typeof fetch);
    const { deps, upsertServer, log } = makeDeps();
    if (refuses) {
      upsertServer.mockImplementation(() => {
        throw Object.assign(new Error(`insert failed for ${mcpUrl}`), { name: `StoreError ${mcpUrl}` });
      });
    }

    const r = await autoSetupLocalPlane({ ...deps, mcpUrl });

    expect(r.status).toBe(refuses ? "error" : answers ? "created" : "skipped");
    expect(JSON.stringify(r)).not.toContain("secret-in-url");
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret-in-url");
  });

  it("MCP bridge URL set but the bridge does not answer the handshake → skipped, no row written", async () => {
    global.fetch = vi.fn(async () => new Response("", { status: 500 })) as unknown as typeof fetch;
    const { deps, upsertServer } = makeDeps();

    const r = await autoSetupLocalPlane({ ...deps, mcpUrl: "http://localhost:9999/mcp" });

    expect(r.status).toBe("skipped");
    expect(upsertServer).not.toHaveBeenCalled();
  });

  it("bridge answers the handshake → wires an enabled streamable-http row, Layer-A allowlist, no bearer", async () => {
    global.fetch = mockMcpBridge(["list_projects"]);
    const { deps, upsertServer } = makeDeps();

    const r = await autoSetupLocalPlane({ ...deps, mcpUrl: "http://localhost:9999/mcp" });

    expect(r.status).toBe("created");
    expect(upsertServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: LOCAL_PLANE.rowId,
        nangoConnectionId: null,
        transport: "streamable-http",
        allowedTools: [...LOCAL_PLANE.allowedTools],
        allowedCatalogTools: null,
      }),
    );
  });
});
