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
 * set — the probe must handle both. It answers only at its own address.
 */
function mockMcpBridge(tools: string[], opts: { url?: string; sse?: boolean; sessionId?: string } = {}): typeof fetch {
  const address = opts.url ?? "http://localhost:9999/mcp";
  const sessionId = opts.sessionId ?? "sess-abc";
  const encode = (envelope: unknown): { body: string; contentType: string } =>
    opts.sse
      ? { body: `event: message\ndata: ${JSON.stringify(envelope)}\n\n`, contentType: "text/event-stream" }
      : { body: JSON.stringify(envelope), contentType: "application/json" };
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url !== address) throw new Error(`unexpected request: ${url}`);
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

  /** Plane with its two projects, its container and its bridge, each only at the given address or name
   *  (by default ours); any other request fails the test. A saved connection's own address refuses its token.
   *  Records the saved config and every request that carries the fixed login, wherever it goes. */
  async function start(opts: {
    running?: boolean;
    reachable?: boolean;
    container?: string;
    bridgeContainer?: string;
    bridgePort?: { code: number; out: string };
    plane?: string[];
    bridge?: string;
    domain?: { code: number; out: string };
    overrides?: Record<string, string>;
    configServices?: { packageName: string; impl: object }[];
    saved?: typeof ANOTHER;
  }) {
    const container = opts.container ?? LOCAL_PLANE.containerName;
    const bridgeContainer = opts.bridgeContainer ?? "cinatra-plane-mcp-1";
    // The host joins the two output streams with a line break.
    const command = (name: string, argv: readonly string[]) => JSON.stringify([name, argv]);
    const answers = new Map([
      [command(container, ["printenv", "APP_DOMAIN"]), opts.domain ?? { code: 0, out: "localhost:3400\n\n" }],
      [command(bridgeContainer, ["printenv", "PUBLISHED_PORT"]), opts.bridgePort ?? { code: 0, out: "3450\n\n" }],
    ]);
    const plane = opts.plane ?? [LOCAL_PLANE.serverUrl];
    const bridgeUrl = opts.bridge ?? LOCAL_PLANE.mcpUrl;
    const unexpected: string[] = [];
    const logins: { url: string; email: string | null; password: string | null }[] = [];
    const bridge = mockMcpBridge(["create_work_item"], { url: bridgeUrl });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    global.fetch = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const sent = String(init?.body ?? "");
      const form = new URLSearchParams(sent);
      if (sent.includes(DEV_LOGIN.adminPassword)) logins.push({ url, email: form.get("email"), password: form.get("password") });
      if (url === bridgeUrl) return bridge(url, init);
      const route = new URL(url).pathname;
      if (opts.saved && url.startsWith(`${opts.saved.baseUrl}/`)) return json({}, 401);
      if (!plane.some((address) => url.startsWith(`${address}/`))) {
        unexpected.push(url);
        throw new Error(`unexpected request: ${url}`);
      }
      if (route === "/api/instances/") return json({ instance: { current_version: SUPPORTED_PLANE_VERSIONS[0] } });
      if (route === "/auth/get-csrf-token/") return json({ csrf_token: "c" });
      if (route === "/api/workspaces/acme/projects/") {
        return json([{ id: "of-plane", identifier: "PDP" }, { id: "demo", identifier: "DEMO" }]);
      }
      if (route === "/api/users/api-tokens/") return json({ token: "minted" }, 201);
      return json({ results: [] });
    }) as unknown as typeof fetch;
    const save = vi.fn(async (_config: unknown) => {});
    const resolveEnvOverrides = () => opts.overrides ?? {};
    registerPlaneConnector({
      secretsCodec: { encryptSecret: () => ({ ciphertext: "", iv: "" }), decryptSecret: () => "old" },
      loadInstanceConfig: async () =>
        opts.saved ? { ...opts.saved, encryptedPat: { ciphertext: "", iv: "" }, updatedAt: "" } : null,
      saveInstanceConfig: save,
      resolveEnvOverrides,
    });
    const { deps, upsertServer } = makeDeps();
    vi.mocked(deps.helpers.probeDockerContainer).mockImplementation(
      (name) => (name === container && (opts.running ?? true)) || name === bridgeContainer,
    );
    vi.mocked(deps.helpers.probeHttpReachableWithRetry).mockImplementation(
      async (url) => plane.some((address) => url === address + LOCAL_PLANE.healthPath) && (opts.reachable ?? true),
    );
    vi.mocked(deps.helpers.dockerExecCapture).mockImplementation(
      (name, argv) => answers.get(command(name, argv)) ?? { code: 1, out: "" },
    );
    const result = await runDevSetup({
      capabilities: {
        resolveProviders: (id: string) =>
          id === "@cinatra-ai/host:external-mcp-registry"
            ? [{ packageName: "host", impl: deps.registry }]
            : id === "@cinatra-ai/host:connector-config"
              ? (opts.configServices ?? [{ packageName: "host", impl: { resolveEnvOverrides } }])
              : [],
      },
      helpers: deps.helpers,
      log: deps.log,
    } as unknown as Parameters<typeof runDevSetup>[0]);
    expect(unexpected).toEqual([]);
    // The health checks go through the host's helpers and carry no login. There is
    // one, at the place where our own Plane is, and none while it does not run.
    const healthChecks = vi.mocked(deps.helpers.probeHttpReachableWithRetry).mock.calls.map(([url]) => url);
    expect(healthChecks).toEqual((opts.running ?? true) ? [plane[0] + LOCAL_PLANE.healthPath] : []);
    expect(deps.helpers.probeHttp).not.toHaveBeenCalled();
    return { result, healthChecks, logins, save, upsertServer, log: vi.mocked(deps.log).mock.calls.flat().join("\n") };
  }

  /** The two requests that carry the fixed login: the first sets up the administrator, the second signs in. */
  const fixedLoginAt = (address: string) =>
    ["/api/instances/admins/sign-up/", "/auth/sign-in/"].map((route) => ({
      url: address + route,
      email: DEV_LOGIN.adminEmail,
      password: DEV_LOGIN.adminPassword,
    }));

  it("connects by itself: signs in with the fixed login, saves the demo project, wires the bridge", async () => {
    const { result, logins, save, upsertServer } = await start({});
    expect(logins).toEqual(fixedLoginAt("http://localhost:3400"));
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: LOCAL_PLANE.serverUrl, workspaceSlug: "acme", projectId: "demo" }),
    );
    expect(result.status).toBe("created");
    expect(upsertServer).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: LOCAL_PLANE.mcpUrl }));
  });

  /** The compose file started with another prefix and other ports. The host finds only names that start with `cinatra-`. */
  const OTHER = {
    container: "cinatra-other-proxy-1",
    bridgeContainer: "cinatra-other-mcp-1",
    bridgePort: { code: 0, out: "9190\n\n" },
    plane: ["http://localhost:9180"],
    bridge: "http://localhost:9190/mcp",
    domain: { code: 0, out: "localhost:9180\n\n" },
    overrides: { devContainerPrefix: "cinatra-other" },
  };

  it("follows another prefix and other ports: container, login, saved connection and bridge", async () => {
    const { result, logins, save, upsertServer, log } = await start(OTHER);
    expect(logins).toEqual(fixedLoginAt("http://localhost:9180"));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: "http://localhost:9180", projectId: "demo" }));
    expect(result).toMatchObject({ status: "created", siteUrl: "http://localhost:9180" });
    expect(upsertServer).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: OTHER.bridge }));
    expect(log).toContain("Plane is up at http://localhost:9180.");
    expect(log).toContain("sign in at http://localhost:9180,");
  });

  it.each([
    ["the container does not run", { running: false }, "cinatra-other-proxy-1 not running"],
    ["Plane does not answer", { reachable: false }, "http://localhost:9180/api/instances/ not reachable"],
  ])("names the place it looked at when %s", async (_name, state, reason) => {
    const { result, upsertServer } = await start({ ...OTHER, ...state });
    expect(result).toEqual({ status: "skipped", reason: expect.stringContaining(reason) });
    expect(upsertServer).not.toHaveBeenCalled();
  });

  it("follows another port also without a prefix, and asks nothing at the default address", async () => {
    const { healthChecks, logins, save, upsertServer } = await start({ ...OTHER, container: undefined, bridgeContainer: undefined, overrides: { devContainerPrefix: "" } });
    expect(healthChecks).toEqual(["http://localhost:9180/api/instances/"]);
    expect(logins).toEqual(fixedLoginAt("http://localhost:9180"));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: "http://localhost:9180" }));
    expect(upsertServer).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: OTHER.bridge }));
  });

  it.each([
    ["does not name it", { code: 1, out: "3999\n" }],
    ["names no port", { code: 0, out: "3999@other.test\n\n" }],
    ["names a port above the last one", { code: 0, out: "65536\n\n" }],
    ["names port zero", { code: 0, out: "0\n\n" }],
  ])("asks the bridge at the default port when its container %s", async (_name, bridgePort) => {
    const { upsertServer } = await start({ bridgePort });
    expect(upsertServer).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: LOCAL_PLANE.mcpUrl }));
  });

  it.each([
    ["offers no service for them", []],
    ["offers a service that cannot read them", [{ packageName: "host", impl: {} }]],
  ])("keeps the default names and addresses when the host %s", async (_name, configServices) => {
    const { result, logins, upsertServer } = await start({ configServices });
    expect(result).toMatchObject({ status: "created", siteUrl: "http://localhost:3400" });
    expect(logins).toEqual(fixedLoginAt("http://localhost:3400"));
    expect(upsertServer).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: "http://localhost:3450/mcp" }));
  });

  it.each(["1", "65535"])("follows port %s, the first and the last one there is", async (port) => {
    const plane = `http://localhost:${port}`;
    const { logins } = await start({ plane: [plane], domain: { code: 0, out: `localhost:${port}\n\n` } });
    expect(logins).toEqual(fixedLoginAt(plane));
    const bridge = `http://localhost:${port}/mcp`;
    const { upsertServer } = await start({ bridge, bridgePort: { code: 0, out: `${port}\n\n` } });
    expect(upsertServer).toHaveBeenCalledWith(expect.objectContaining({ serverUrl: bridge }));
  });

  it("keeps the fixed login to itself when the container does not run", async () => {
    const { logins, save } = await start({ running: false });
    expect(logins).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });

  it.each([
    ["does not tell its port", { code: 1, out: "localhost:3400\n" }],
    ["tells an address of another machine", { code: 0, out: "localhost:3400@other.test\n\n" }],
    ["tells an address with a path", { code: 0, out: "localhost:3400/other\n\n" }],
    ["tells a port above the last one", { code: 0, out: "localhost:65536\n\n" }],
    ["tells port zero", { code: 0, out: "localhost:0\n\n" }],
  ])("asks the Plane at the default address only whether it is there, and never signs in, when our container %s", async (_name, domain) => {
    const { healthChecks, logins, save } = await start({ domain });
    expect(healthChecks).toEqual(["http://localhost:3400/api/instances/"]);
    expect(logins).toEqual([]);
    expect(save).not.toHaveBeenCalled();
    const asked = vi.mocked(global.fetch).mock.calls.map(([url]) => String(url));
    expect(asked.filter((url) => url.startsWith(LOCAL_PLANE.serverUrl))).toEqual([]);
  });

  it("never sends the fixed login to an address from an override", async () => {
    const { logins, save } = await start({
      plane: [LOCAL_PLANE.serverUrl, "http://plane.override.test"],
      overrides: { baseUrl: "http://plane.override.test" },
    });
    expect(logins).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });

  it("does not replace a saved connection to another Plane, also when its token is refused", async () => {
    const { logins, save } = await start({ saved: ANOTHER });
    expect(logins).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });
});

describe("runDevSetup (the MCP bridge URL comes from the host)", () => {
  it("wires the row at the URL the host resolves and ignores the old process variable", async () => {
    process.env.PLANE_MCP_URL = "http://plane.process.test/mcp";
    global.fetch = mockMcpBridge(["list_projects"], { url: "http://plane.override.test/mcp" });
    const { deps, upsertServer } = makeDeps();
    const resolveEnvOverrides = vi.fn((_pkg: string) => ({ mcpUrl: "http://plane.override.test/mcp" }));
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
    // The three requests of the handshake, each to that address.
    expect(vi.mocked(global.fetch).mock.calls.map(([url]) => url)).toEqual(Array(3).fill("http://plane.override.test/mcp"));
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

  it("names the bridge of the site it was given when none answers there", async () => {
    global.fetch = vi.fn(async () => new Response("", { status: 500 })) as unknown as typeof fetch;
    const { deps, log } = makeDeps();
    const site = { containerName: "cinatra-other-proxy-1", serverUrl: "http://localhost:9180", mcpUrl: "http://localhost:9190/mcp" };

    expect((await autoSetupLocalPlane({ ...deps, site })).status).toBe("skipped");

    expect(vi.mocked(global.fetch).mock.calls.map(([url]) => url)).toEqual([site.mcpUrl]);
    expect(log.mock.calls.flat().join("\n")).toContain(`serves it at ${site.mcpUrl};`);
  });

  it.each([
    ["the bridge does not answer", false, false],
    ["the row is written", true, false],
    ["the store refuses the row", true, true],
  ])("an address that carries a credential is in no message: %s", async (_name, answers, refuses) => {
    const mcpUrl = "http://user:secret-in-url@bridge.test/mcp?token=secret-in-url";
    global.fetch = answers
      ? mockMcpBridge(["list_projects"], { url: mcpUrl })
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
