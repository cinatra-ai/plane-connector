// The one-shot service of the compose file: what it creates in a new Plane, and
// what it leaves alone at the next start.

import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const folder = join(__dirname, "../../cinatra/dev/services/plane-bootstrap");
const content = JSON.parse(readFileSync(join(folder, "content.json"), "utf8")) as {
  project: { identifier: string };
  workItems: { id: string; name: string }[];
};
const ids = content.workItems.map((item) => item.id);
const login = { email: "a@plane.localhost", password: "right", workspaceName: "ACME Group", workspaceSlug: "acme" };

type Project = { id: string; identifier: string };

/** A Plane that keeps its data, with the one project Plane itself adds to a new workspace. */
function fakePlane() {
  const plane = {
    admin: undefined as string | undefined,
    workspace: false,
    tokens: [] as string[],
    minted: 0,
    projects: [] as Project[],
    items: [] as { id: string; project: string }[],
    failItem: undefined as string | undefined,
    fetch: undefined as unknown as typeof fetch,
  };
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers });
  plane.fetch = (async (url: string, init: RequestInit = {}) => {
    const route = new URL(url).pathname;
    const headers = new Headers(init.headers);
    const cookie = headers.get("cookie") ?? "";
    if (route === "/auth/get-csrf-token/") return json({ csrf_token: "form" }, 200, { "set-cookie": "csrftoken=c; Path=/" });
    if (route.startsWith("/api/v1/")) {
      // Plane answers 403 both for a token it does not know and for a workspace that is gone.
      if (!plane.tokens.includes(headers.get("x-api-key") ?? "")) return json({}, 403);
      if (route === "/api/v1/users/me/") return json({ id: "user" });
      if (!plane.workspace) return json({}, 403);
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      const inProject = /projects\/([^/]+)\/work-items\/$/.exec(route)?.[1];
      if (inProject) {
        if (body.external_id === plane.failItem) return json({}, 500);
        if (plane.items.some((i) => i.id === body.external_id && i.project === inProject)) return json({}, 409);
        plane.items.push({ id: body.external_id, project: inProject });
        return json({ id: "item" }, 201);
      }
      if (!body) return json({ results: plane.projects });
      const project = { id: randomUUID(), identifier: body.identifier };
      plane.projects.push(project);
      return json(project, 201);
    }
    if (headers.get("x-csrftoken") !== "form" || !cookie.includes("csrftoken=c")) return json({}, 403);
    const form = init.body as URLSearchParams;
    if (route === "/api/instances/admins/sign-up/") {
      plane.admin ??= form.get("password") ?? "";
      return new Response(null, { status: 302, headers: { location: "/god-mode/" } });
    }
    if (route === "/auth/sign-in/") {
      return form.get("password") === plane.admin
        ? new Response(null, { status: 302, headers: { location: "/", "set-cookie": "session-id=s; HttpOnly" } })
        : new Response(null, { status: 302, headers: { location: "/?error_code=5035" } });
    }
    if (!cookie.includes("session-id=s")) return json({}, 401);
    if (route === "/api/workspaces/") {
      if (plane.workspace) return json({}, 409);
      plane.workspace = true;
      plane.projects.push({ id: "project-of-plane", identifier: "PDP" });
      return json({}, 201);
    }
    if (route === "/api/users/api-tokens/") {
      const token = `token-${plane.minted++}`;
      plane.tokens.push(token);
      return json({ token }, 201);
    }
    throw new Error(`unexpected request: ${route}`);
  }) as typeof fetch;
  return plane;
}

let stateDir: string;
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "plane-bootstrap-"));
});
afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

const logged: string[] = [];
async function start(plane: ReturnType<typeof fakePlane>): Promise<void> {
  const { bootstrap } = await import(/* @vite-ignore */ pathToFileURL(join(folder, "bootstrap.mjs")).href);
  await bootstrap({
    baseUrl: "http://plane.test",
    login,
    content,
    stateDir,
    fetchImpl: plane.fetch,
    log: (message: string) => logged.push(message),
  });
}
const savedToken = () => readFileSync(join(stateDir, "token"), "utf8");
const demoItems = (plane: ReturnType<typeof fakePlane>) => plane.items.map((i) => i.id);

describe("plane-bootstrap", () => {
  it("prepares a new Plane: a token for the bridge, the demo project and its items", async () => {
    const plane = fakePlane();
    await start(plane);

    expect(savedToken()).toBe("token-0");
    expect(statSync(join(stateDir, "token")).mode & 0o777).toBe(0o600);
    expect(plane.projects.map((p) => p.identifier)).toEqual(["PDP", content.project.identifier]);
    expect(demoItems(plane)).toEqual(ids);
    expect(logged.join("\n")).not.toMatch(/token-0|right/);
  });

  it("changes nothing at the next start, also when somebody deleted an item or the project", async () => {
    const plane = fakePlane();
    await start(plane);
    plane.items.splice(0, 1);
    await start(plane);
    expect(plane.tokens).toHaveLength(1);
    expect(demoItems(plane)).toEqual(ids.slice(1));

    plane.projects.pop();
    await start(plane);
    expect(plane.projects.map((p) => p.identifier)).toEqual(["PDP"]);
  });

  it("goes on where a failed start stopped, without a second copy", async () => {
    const plane = fakePlane();
    plane.failItem = ids[1];
    await expect(start(plane)).rejects.toThrow(ids[1]);
    plane.failItem = undefined;
    await start(plane);
    expect(demoItems(plane)).toEqual(ids);
  });

  it("replaces a refused token and creates nothing else again", async () => {
    const plane = fakePlane();
    await start(plane);
    plane.tokens = [];
    plane.items.splice(0, 1);
    await start(plane);
    expect(savedToken()).toBe("token-1");
    expect(demoItems(plane)).toEqual(ids.slice(1));
  });

  it("does not bring a deleted project back when the token was revoked too", async () => {
    const plane = fakePlane();
    await start(plane);
    plane.projects.pop();
    plane.items = [];
    plane.tokens = [];
    await start(plane);
    expect(savedToken()).toBe("token-1");
    expect(plane.projects.map((p) => p.identifier)).toEqual(["PDP"]);
    expect(plane.items).toEqual([]);
  });

  it("does not bring a deleted workspace back, and mints no token for it", async () => {
    const plane = fakePlane();
    await start(plane);
    plane.workspace = false;
    plane.projects = [];
    plane.items = [];
    await start(plane);
    expect(plane.minted).toBe(1);
    plane.tokens = [];
    await start(plane);
    await start(plane);
    expect(plane.minted).toBe(2);
    expect(plane.workspace).toBe(false);
  });

  it.each([
    ["after the demo project was deleted", true],
    ["that was there before", false],
  ])("leaves alone and names a project with the same identifier %s", async (_name, deletedFirst) => {
    const plane = fakePlane();
    if (deletedFirst) {
      await start(plane);
      plane.projects.pop();
      plane.items = [];
    }
    plane.projects.push({ id: "of-a-person", identifier: content.project.identifier });
    logged.length = 0;
    await start(plane);
    await start(plane);
    expect(plane.items).toEqual([]);
    expect(plane.projects.filter((p) => p.identifier === content.project.identifier)).toHaveLength(1);
    expect(logged.join("\n")).toContain(`"${content.project.identifier}" is not ours`);
  });

  it("fails and saves no token when the administrator is another one", async () => {
    const plane = fakePlane();
    plane.admin = "chosen by hand";
    await expect(start(plane)).rejects.toThrow("development login was refused");
    expect(savedToken).toThrow();
    expect(plane.tokens).toEqual([]);
  });
});
