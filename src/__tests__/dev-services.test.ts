// The development hook finds Plane by a fixed container name and port. The
// compose file in cinatra/dev/services/ must bring up exactly those by default, on the
// proxy, and must publish nothing beyond the loopback interface.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { DEV_LOGIN, LOCAL_PLANE } from "../dev-setup";
import { SUPPORTED_PLANE_VERSIONS } from "../plane-provision";

type Port = string | number | { host_ip?: string; published?: string | number; target?: number };
type Service = {
  image?: string;
  container_name?: string;
  network_mode?: string;
  ports?: Port[];
  extra_hosts?: string[];
  environment?: Record<string, string>;
  extends?: unknown;
  volumes?: string[];
  depends_on?: Record<string, { condition: string }>;
};

const root = join(__dirname, "../..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { cinatra: { devServices?: string; envOverrides: Record<string, string> } };

/** With merge keys (`<<`) resolved, as Compose reads the file. */
const readCompose = (text: string) => parse(text, { merge: true }) as { include?: unknown; services: Record<string, Service> };
const compose = readCompose(readFileSync(join(root, "cinatra/dev/services/compose.yml"), "utf8"));
const { services } = compose;

/** A value with every `${NAME:-default}` replaced by its default. */
const byDefault = (value: unknown): string => String(value).replace(/\$\{[A-Z_]+:-([^}]*)\}/g, "$1");

/** One published port as `host address:host port:container port`, in either form Compose accepts. */
const address = (port: Port): string =>
  typeof port === "object" ? `${port.host_ip ?? ""}:${byDefault(port.published)}:${port.target}` : byDefault(port);

/** Docker pulls by digest, so the digest decides which release runs. */
const PLANE_IMAGES: Record<string, string> = {
  "plane-backend": "sha256:2cdcb5f778c6ccacebce0e5a751d39fac4a549a44e049a5b110a7623cfdad139",
  "plane-live": "sha256:2073b6950a394545ea1db6ed4157e951ad5a6e1881e74f4f9238ace6c35bbf3d",
  "plane-frontend": "sha256:c178fd85c4588165262cfe748bd103fdeccebbbab827c53e71b9ce32fff84f86",
  "plane-space": "sha256:e08c2c8741ae6f81a9326dc9201e7e09c0c411b87a20198f9ea9e5cf2fae3488",
  "plane-admin": "sha256:ff9219127a2c2c4a4bb066d6a0e25a5fc6a11204cf8484b521dada53d696fe43",
  "plane-proxy": "sha256:b4f8bb6998052dcd1488171a90d473674cefbc6ec77114d5095b48c805f4ad27",
};

/** Every published port of a file, as `[service, address]`. */
const published = (file: { services: Record<string, Service> }) =>
  Object.entries(file.services).flatMap(([name, s]) => (s.ports ?? []).map((p) => [name, address(p)]));

describe("cinatra/dev/services/compose.yml", () => {
  it("is the file the manifest declares, so Cinatra's demo setup starts it", () => {
    expect(manifest.cinatra.devServices).toBe("./cinatra/dev/services/compose.yml");
  });

  it("uses the manifest's development overrides for the container prefix and ports", () => {
    const source = readFileSync(join(root, "cinatra/dev/services/compose.yml"), "utf8");
    const variables = source.matchAll(/\$\{(\w+):-/g);
    const names = new Set(Array.from(variables, (m) => m[1]).filter((key) =>
      /^(?:CINATRA_EXT_|.*_DEV_(?:CONTAINER_PREFIX|HTTP_PORT|MCP_PORT)$)/.test(key),
    ));
    const declared = Object.entries(manifest.cinatra.envOverrides).filter(([, target]) =>
      String(target).startsWith("settings:dev"),
    );
    expect(names).toEqual(new Set(declared.map(([key]) => key)));
    expect(Object.fromEntries(declared)).toEqual({
      "CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__DEV_CONTAINER_PREFIX": "settings:devContainerPrefix",
      "CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__DEV_HTTP_PORT": "settings:devHttpPort",
      "CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__DEV_MCP_PORT": "settings:devMcpPort",
    });
  });

  // Breaks if one place keeps a fixed port or takes the variable of the other port.
  it("takes the port of Plane and the port of the bridge from their own variable in every place", () => {
    const http = "${CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__DEV_HTTP_PORT:-3400}";
    const mcp = "${CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__DEV_MCP_PORT:-3450}";
    expect(services["plane-proxy"].ports).toEqual([`127.0.0.1:${http}:80`]);
    expect(services["plane-mcp"].ports).toEqual([`127.0.0.1:${mcp}:8211`]);
    const addresses = Object.values(services).flatMap((s) =>
      Object.entries(s.environment ?? {}).filter(([key]) => ["WEB_URL", "CORS_ALLOWED_ORIGINS", "APP_DOMAIN"].includes(key)),
    );
    expect(new Set(addresses.map(([key]) => key))).toEqual(new Set(["WEB_URL", "CORS_ALLOWED_ORIGINS", "APP_DOMAIN"]));
    for (const [key, value] of addresses) {
      expect(value, key).toBe(key === "APP_DOMAIN" ? `localhost:${http}` : `http://localhost:${http}`);
    }
  });

  it("gives the proxy the container name and the port the development hook looks for", () => {
    const proxy = services["plane-proxy"];
    expect(byDefault(proxy.image)).toMatch(/^makeplane\/plane-proxy:/);
    expect(byDefault(proxy.container_name)).toBe(LOCAL_PLANE.containerName);
    expect(proxy.ports?.map(address)).toEqual([`127.0.0.1:${new URL(LOCAL_PLANE.serverUrl).port}:80`]);
  });

  it("tells the proxy the port it is published on: the development hook reads it there", () => {
    const proxy = services["plane-proxy"];
    const port = /^127\.0\.0\.1:(.+):80$/.exec(String(proxy.ports?.[0]))?.[1];
    expect(port).toContain("CINATRA_EXT_CINATRA_HAI_SPLANE_HCONNECTOR__DEV_HTTP_PORT");
    expect(proxy.environment?.APP_DOMAIN).toBe(`localhost:${port}`);
  });

  it("starts the pinned images of a Plane release the connector can sign in to", () => {
    const images = Object.values(services).map((s) => byDefault(s.image)).filter((i) => i.startsWith("makeplane/"));
    expect(images).toHaveLength(10);
    for (const image of images) {
      const [, name, release, digest] = /^makeplane\/([a-z-]+):v([0-9.]+)@(sha256:[0-9a-f]{64})$/.exec(image) ?? [];
      expect(SUPPORTED_PLANE_VERSIONS, image).toContain(release);
      expect(digest, image).toBe(PLANE_IMAGES[name]);
    }
  });

  it("publishes only the ports of the proxy and the bridge, on the loopback interface", () => {
    expect(published(compose)).toEqual([
      ["plane-proxy", "127.0.0.1:3400:80"],
      ["plane-mcp", `127.0.0.1:${new URL(LOCAL_PLANE.mcpUrl).port}:8211`],
    ]);
    for (const [name, s] of Object.entries(services)) expect(s.network_mode, name).toBeUndefined();
  });

  it("sees a port that comes in through a merge key, and takes nothing from another file", () => {
    const merged = readCompose("x-open: &open\n  ports: ['8000:8000']\nservices:\n  api:\n    <<: *open\n");
    expect(published(merged)).toEqual([["api", "8000:8000"]]);
    expect(compose).not.toHaveProperty("include");
    for (const [name, s] of Object.entries(services)) expect(s, name).not.toHaveProperty("extends");
  });

  it("creates the login the development hook signs in with", () => {
    expect(services["plane-bootstrap"].environment).toMatchObject({
      PLANE_ADMIN_EMAIL: DEV_LOGIN.adminEmail,
      PLANE_ADMIN_PASSWORD: DEV_LOGIN.adminPassword,
      PLANE_WORKSPACE_NAME: DEV_LOGIN.workspaceName,
      PLANE_WORKSPACE_SLUG: DEV_LOGIN.workspaceSlug,
    });
    const content = JSON.parse(readFileSync(join(root, "cinatra/dev/services/plane-bootstrap/content.json"), "utf8"));
    expect(content.project.identifier).toBe(DEV_LOGIN.projectIdentifier);
  });

  it("starts the bridge without a profile, after the one-shot service left the token", () => {
    const bridge = services["plane-mcp"];
    expect(bridge).not.toHaveProperty("profiles");
    expect(bridge.depends_on).toEqual({ "plane-bootstrap": { condition: "service_completed_successfully" } });
    expect(bridge.environment?.PLANE_WORKSPACE_SLUG).toBe(DEV_LOGIN.workspaceSlug);
    expect(bridge.volumes).toEqual(["plane-bridge:/run/plane-bridge:ro"]);
    expect(services["plane-bootstrap"].volumes).toContain("plane-bridge:/run/plane-bridge");
  });

  it("lets the services that check and send webhooks reach the host", () => {
    for (const name of ["plane-api", "plane-worker"]) {
      expect(services[name].extra_hosts, name).toContain("host.docker.internal:host-gateway");
      expect(services[name].environment?.WEBHOOK_ALLOWED_HOSTS, name).toBe("host.docker.internal");
    }
  });
});
