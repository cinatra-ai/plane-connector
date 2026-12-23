// The development hook finds Plane by a fixed container name and port. The
// compose file in dev-services/ must bring up exactly those by default.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { LOCAL_PLANE } from "../dev-setup";
import { SUPPORTED_PLANE_VERSIONS } from "../plane-provision";

/** The compose file with every `${NAME:-default}` replaced by its default. */
const compose = readFileSync(join(__dirname, "../../dev-services/compose.yml"), "utf8").replace(
  /\$\{[A-Z_]+:-([^}]*)\}/g,
  "$1",
);

describe("dev-services/compose.yml", () => {
  it("names the container and the port the development hook looks for", () => {
    expect(compose).toContain(`container_name: ${LOCAL_PLANE.containerName}\n`);
    expect(compose).toContain(`"127.0.0.1:${new URL(LOCAL_PLANE.serverUrl).port}:80"`);
  });

  it("starts a Plane release the connector can sign in to", () => {
    const releases = [...compose.matchAll(/image: makeplane\/plane-[a-z]+:v([0-9.]+)@sha256:/g)].map((m) => m[1]);
    expect(releases).toHaveLength(9);
    for (const release of releases) expect(SUPPORTED_PLANE_VERSIONS).toContain(release);
  });

  it("publishes ports on the loopback interface only", () => {
    const published = [...compose.matchAll(/ports:\n((?: +- .*\n)+)/g)].flatMap((m) => m[1].trim().split(/\n\s*/));
    expect(published).toHaveLength(2);
    for (const port of published) expect(port).toMatch(/^- "127\.0\.0\.1:/);
  });
});
