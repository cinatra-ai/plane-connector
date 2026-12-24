// Prepares the development Plane of ../compose.yml, in its one-shot service
// `plane-bootstrap`: the administrator, a workspace, an access token for the MCP
// bridge, a project and the demo content of content.json.
//
// Every start of the services runs it again, so each step takes what exists:
//   - a token that still works stays; only a refused one (401, 403) is replaced;
//   - the workspace, the project and each item are created once. The record alone
//     says what is ours: what it names and Plane no longer has was deleted and
//     stays so, and a project it does not name belongs to somebody else.
//
// The login is a fixed development value (see ../compose.yml). The token is a
// real one: it goes to the volume the bridge reads and into no message.
//
// The sign-in and token addresses are internal to Plane 1.3.1, the release
// ../compose.yml pins. src/plane-provision.ts signs in the same way; it runs in
// the application and cannot be loaded here.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

/** Marks an item in Plane as one of ours, so that Plane itself refuses a second copy. */
const CONTENT_SOURCE = "cinatra-demo";

const readOr = (file, fallback) => {
  try {
    return readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return fallback;
    throw err;
  }
};

/** Written beside and renamed, so that a stop in the middle leaves no half file. */
const save = (file, text) => {
  writeFileSync(`${file}.new`, text, { mode: 0o600 });
  renameSync(`${file}.new`, file);
};

/** A POST in one browser session: Plane mints a token only for a signed-in user. */
function sessionPost(baseUrl, fetchImpl) {
  const cookies = new Map();
  const send = async (route, init = {}) => {
    const cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const res = await fetchImpl(`${baseUrl}${route}`, {
      ...init,
      headers: { accept: "application/json", ...init.headers, cookie },
      // Plane answers a sign-in with a redirect that carries the cookie and the outcome.
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    for (const line of res.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line) ?? [];
      if (name) cookies.set(name, value);
    }
    return res;
  };
  return async (route, body) => {
    const issued = await send("/auth/get-csrf-token/");
    if (!issued.ok) throw new Error(`Plane gave no form token (HTTP ${issued.status})`);
    const headers = { "x-csrftoken": (await issued.json()).csrf_token };
    if (body instanceof URLSearchParams) return send(route, { method: "POST", headers, body });
    headers["content-type"] = "application/json";
    return send(route, { method: "POST", headers, body: JSON.stringify(body) });
  };
}

/** Sign in, creating the administrator where it is missing, and mint a token. `isNew`: create the workspace too. */
async function mintToken({ baseUrl, login, isNew, fetchImpl }) {
  const post = sessionPost(baseUrl, fetchImpl);
  // On a Plane that has an administrator this changes nothing; the sign-in decides.
  await post(
    "/api/instances/admins/sign-up/",
    new URLSearchParams({
      email: login.email,
      password: login.password,
      first_name: "Cinatra",
      last_name: "Demo",
      company_name: login.workspaceName,
      is_telemetry_enabled: "0",
    }),
  );
  const signIn = await post("/auth/sign-in/", new URLSearchParams({ email: login.email, password: login.password }));
  const outcome = signIn.headers.get("location");
  if (signIn.status >= 400 || (outcome && new URL(outcome, baseUrl).searchParams.has("error_code"))) {
    throw new Error(
      `the development login was refused (HTTP ${signIn.status}). If this Plane has an administrator of your own, ` +
        "delete its data (README.md, Development services) or connect it on the setup page",
    );
  }
  if (isNew) {
    const workspace = await post("/api/workspaces/", {
      name: login.workspaceName,
      slug: login.workspaceSlug,
      organization_size: "1-10",
    });
    // 400 and 409: the workspace exists.
    if (!workspace.ok && ![400, 409].includes(workspace.status)) {
      throw new Error(`the workspace was not created (HTTP ${workspace.status})`);
    }
  }
  const minted = await post("/api/users/api-tokens/", { label: "cinatra-plane-mcp-demo" });
  const token = minted.ok ? (await minted.json()).token : undefined;
  if (typeof token !== "string" || token === "") throw new Error(`no access token was minted (HTTP ${minted.status})`);
  return token;
}

/**
 * Prepare Plane at `baseUrl`. `stateDir` keeps the token (`token`) and the record
 * of what was created (`created.json`). Throws when a step fails.
 */
export async function bootstrap({ baseUrl, login, content, stateDir, fetchImpl = fetch, log = console.log }) {
  const tokenFile = path.join(stateDir, "token");
  const recordFile = path.join(stateDir, "created.json");
  const projectsRoute = `/api/v1/workspaces/${login.workspaceSlug}/projects/`;
  const api = (token, route, body) =>
    fetchImpl(`${baseUrl}${route}`, {
      method: body ? "POST" : "GET",
      headers: { "x-api-key": token, accept: "application/json", "content-type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });

  mkdirSync(stateDir, { recursive: true });
  let record = JSON.parse(readOr(recordFile, "null"));
  let token = readOr(tokenFile, "");
  // Asked of the user, not of the workspace: Plane answers 403 for a deleted workspace too.
  const known = token ? await api(token, "/api/v1/users/me/") : undefined;
  if (!known || [401, 403].includes(known.status)) {
    token = await mintToken({ baseUrl, login, isNew: record === null, fetchImpl });
    save(tokenFile, token);
    log("minted an access token for the MCP bridge");
  } else if (!known.ok) {
    throw new Error(`the access token could not be checked (HTTP ${known.status})`);
  }

  const listed = await api(token, projectsRoute);
  if (record && [403, 404].includes(listed.status)) {
    log("the demo workspace was deleted; it stays so");
    return;
  }
  if (!listed.ok) throw new Error(`the projects could not be read (HTTP ${listed.status})`);
  const projects = (await listed.json()).results;

  if (!projects.some((p) => p.id === record?.projectId)) {
    const { identifier, name } = content.project;
    const isTaken = projects.some((p) => p.identifier === identifier);
    if (isTaken) log(`the project with the identifier "${identifier}" is not ours; it is left alone`);
    else if (record) log("the demo project was deleted; it stays so");
    if (isTaken || record) return;
    const created = await api(token, projectsRoute, content.project);
    if (!created.ok) throw new Error(`the project was not created (HTTP ${created.status})`);
    record = { projectId: (await created.json()).id, items: [] };
    save(recordFile, JSON.stringify(record));
    log(`created the project "${name}"`);
  }
  for (const { id, ...item } of content.workItems) {
    if (record.items.includes(id)) continue;
    const created = await api(token, `${projectsRoute}${record.projectId}/work-items/`, {
      ...item,
      external_source: CONTENT_SOURCE,
      external_id: id,
    });
    // 409: Plane has the item, and only the record of it was lost.
    if (!created.ok && created.status !== 409) throw new Error(`the item "${id}" was not created (HTTP ${created.status})`);
    record.items.push(id);
    save(recordFile, JSON.stringify(record));
    log(`demo item "${id}": ${created.ok ? "created" : "already there"}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  try {
    await bootstrap({
      baseUrl: env.PLANE_BASE_URL,
      login: {
        email: env.PLANE_ADMIN_EMAIL,
        password: env.PLANE_ADMIN_PASSWORD,
        workspaceName: env.PLANE_WORKSPACE_NAME,
        workspaceSlug: env.PLANE_WORKSPACE_SLUG,
      },
      content: JSON.parse(readFileSync(new URL("./content.json", import.meta.url), "utf8")),
      stateDir: env.STATE_DIR,
      log: (message) => console.log(`[plane-bootstrap] ${message}`),
    });
    console.log("[plane-bootstrap] ready");
  } catch (err) {
    console.error(`[plane-bootstrap] ${err instanceof Error ? err.message : "failed"}`);
    process.exitCode = 1;
  }
}
