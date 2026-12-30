import "server-only";

// Server-side helper for issuing REST calls against a live Plane instance,
// resolving the active instance config (base URL + workspace slug + project id)
// and decrypting the PAT in-process from the host-bound deps slot.
//
// SMOKE-PROVEN auth contract (Plane CE 1.3.1, on-the-wire, cinatra#315):
//   - X-API-Key is the SOLE authenticator. The running api auth middleware
//     reads ONLY request.headers.get("X-Api-Key") (case-insensitive) and never
//     reads x-workspace-slug. The workspace comes from the URL PATH segment.
//   - Matrix: X-API-Key alone -> 200; slug-only -> 401; no headers -> 401;
//     invalid key -> 403 {"detail":"Given API token is not valid"};
//     Authorization: Bearer <pat> -> 401 (NOT accepted).
//   - PAT: user-level token (plane_api_..., len 42), minted via
//     POST /api/users/api-tokens/. Authz is enforced server-side: a valid PAT
//     against a non-member workspace -> 403, against a bogus project id -> 403.
//
// SMOKE-PROVEN date contract:
//   - REST CREATE/PATCH accept start_date / target_date as strict day-level
//     ISO calendar dates (YYYY-MM-DD); a malformed value -> 400.
//   - CRITICAL: REST SILENTLY DROPS due_date (201 but the date vanishes, no
//     error). This connector NEVER sends due_date to REST and ALWAYS asserts the
//     echoed dates after a write (see plane-connector.ts assertEchoedDate).
//
// SMOKE-PROVEN path contract:
//   - /work-items/ and /issues/ are ALIASES on 1.3.1 CE (same endpoint, same
//     shape). /work-items/ is the forward-looking name and is used here.

import { AsyncLocalStorage } from "node:async_hooks";

import { getPlaneDeps, type PlaneInstanceConfig } from "./deps";
import { isPlaneWorkItem } from "./plane-work-item";

export class PlaneRestError extends Error {
  readonly status: number;
  readonly body?: string;
  constructor(status: number, message: string, body?: string) {
    super(message);
    this.name = "PlaneRestError";
    this.status = status;
    this.body = body;
  }
}

export class PlaneConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlaneConfigError";
  }
}

type ResolvedPlaneInstance = { config: PlaneInstanceConfig; pat: string };

// cinatra#6285: one tool call reads the configuration ONCE. Inside
// `withPinnedPlaneInstance`, every `planeRest` call of that call uses the same
// snapshot, so a project change in the middle cannot split its lookup, create
// and read-back across two projects.
const pinnedInstance = new AsyncLocalStorage<ResolvedPlaneInstance>();

/** Run `run` with the instance configuration read once and pinned for every
 *  Plane REST call it makes. Throws `PlaneConfigError` as `planeRest` does. */
export async function withPinnedPlaneInstance<T>(
  run: (config: PlaneInstanceConfig) => Promise<T>,
): Promise<T> {
  const resolved = await resolveInstance();
  return pinnedInstance.run(resolved, () => run(resolved.config));
}

/** Resolve the active Plane instance config + the decrypted PAT (in-process),
 *  or the snapshot pinned by `withPinnedPlaneInstance`. */
async function resolveInstance(): Promise<ResolvedPlaneInstance> {
  const pinned = pinnedInstance.getStore();
  if (pinned) return pinned;
  const deps = getPlaneDeps();
  let config: PlaneInstanceConfig | null;
  try {
    config = await deps.loadInstanceConfig();
  } catch (err) {
    throw new PlaneConfigError(
      `Plane instance configuration could not be read: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!config) {
    throw new PlaneConfigError(
      "Plane instance not configured — connect a Plane workspace + project via the connector setup page first.",
    );
  }
  return { config, pat: decryptPlanePat(config) };
}

/** The decrypted PAT of a stored instance config. */
export function decryptPlanePat(config: PlaneInstanceConfig): string {
  const deps = getPlaneDeps();
  let pat: string;
  try {
    // In-process decrypt; the plaintext PAT never leaves this server-side scope
    // other than as the X-API-Key header on the upstream call below.
    pat = deps.secretsCodec.decryptSecret(config.encryptedPat, config.instanceId);
  } catch (err) {
    throw new PlaneConfigError(
      `Plane PAT could not be decrypted: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!pat) {
    throw new PlaneConfigError("Plane PAT is empty after decryption.");
  }
  return pat;
}

/** The bounded read that proves an instance: a list answer means that the PAT
 *  authenticates and that the workspace and the project resolve. */
export const PLANE_PROBE_PATH = "/work-items/?per_page=1";

/** The most that is kept of an answer to the check below: far more than one work
 *  item with a long text. */
const PROBE_MAX_BYTES = 5 * 1024 * 1024;

/** The bytes of an answer, or null when it has none or is longer than the limit:
 *  reading stops with the first piece that passes it, and that piece is not kept.
 *  Throws only when the reading itself fails. */
async function bytesWithinLimit(response: Response): Promise<Uint8Array | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  // One buffer of the full size, so the number of the pieces costs no memory.
  const kept = new Uint8Array(PROBE_MAX_BYTES);
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return kept.subarray(0, bytes);
    if (bytes + value.byteLength > PROBE_MAX_BYTES) {
      reader.cancel().catch(() => {});
      return null;
    }
    kept.set(value, bytes);
    bytes += value.byteLength;
  }
}

/**
 * Ask Plane with exactly this configuration and PAT, whatever is stored.
 * Throws when Plane does not answer with a list of work items. A redirect is not
 * followed and counts as no answer: it has to come from the address that was given.
 * The time limit holds until the whole answer is read.
 *
 * SECRET BOUNDARY: the messages are fixed labels and the HTTP status. The text of
 * a failed fetch can repeat a header, and the body of an answer is not ours.
 */
export async function assertPlaneInstanceAnswers(config: PlaneInstanceConfig, pat: string): Promise<void> {
  const notReached = () => new PlaneRestError(0, "upstream fetch failed (network/timeout)");
  const response = await fetch(`${projectBase(config)}${PLANE_PROBE_PATH}`, {
    method: "GET",
    headers: { "x-api-key": pat, accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  }).catch(() => null);
  if (!response?.ok) {
    // Only the status counts here, so the body is dropped unread.
    response?.body?.cancel().catch(() => {});
    if (!response || response.status < 400) throw notReached();
    throw new PlaneRestError(response.status, `Plane REST GET ${PLANE_PROBE_PATH} -> HTTP ${response.status}`);
  }
  const bytes = await bytesWithinLimit(response).catch(() => {
    throw notReached();
  });
  let list: unknown;
  try {
    // Strict: a byte that is no UTF-8 makes the answer invalid, it is not replaced.
    list = bytes && JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    list = undefined;
  }
  const rows = Array.isArray(list) ? list : (list as { results?: unknown } | null | undefined)?.results;
  if (!Array.isArray(rows) || !rows.every(isPlaneWorkItem)) {
    throw new PlaneRestError(200, "failed to parse Plane REST response as JSON");
  }
}

/** A name as one part of an address. No name, "." and ".." are refused: they stay
 *  as they are when they are encoded, and the request goes to another path. */
function addressPart(name: string, refusal: string): string {
  if (/^\.{0,2}$/.test(name)) throw new PlaneConfigError(refusal);
  return encodeURIComponent(name);
}

/** Strip trailing "/" from a URL, in LINEAR time. A regex like `/\/+$/` is a
 *  polynomial-ReDoS hazard on adversarial input (CodeQL js/polynomial-redos), so
 *  scan the tail directly instead. */
export function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47 /* "/" */) end -= 1;
  return s.slice(0, end);
}

/** The REST base of a workspace: `${baseUrl}/api/v1/workspaces/{slug}`. */
export function workspaceBase(baseUrl: string, workspaceSlug: string): string {
  return `${trimTrailingSlashes(baseUrl)}/api/v1/workspaces/${addressPart(workspaceSlug, "Workspace slug is required.")}`;
}

/** Build the project-scoped REST base for the active instance:
 *  `${baseUrl}/api/v1/workspaces/{slug}/projects/{projectId}`. */
function projectBase(config: PlaneInstanceConfig): string {
  return `${workspaceBase(config.baseUrl, config.workspaceSlug)}/projects/${addressPart(config.projectId, "Project id is required.")}`;
}

export type PlaneRestMethod = "GET" | "POST" | "PATCH" | "DELETE";

/**
 * Issue a single REST call against the active Plane instance's project scope.
 * `path` is appended to the project base (e.g. "/work-items/", or
 * "/work-items/{id}/"). Returns the parsed JSON body (or null for 204).
 *
 * Auth: attaches `X-API-Key: <pat>` (the SOLE authenticator). Never sends
 * Authorization: Bearer (smoke-proven 401). x-workspace-slug is intentionally
 * NOT sent — the slug is in the path; sending it is harmless but not
 * load-bearing for REST.
 */
export async function planeRest<T = unknown>(
  method: PlaneRestMethod,
  path: string,
  body?: Record<string, unknown>,
): Promise<T | null> {
  const { config, pat } = await resolveInstance();
  const url = `${projectBase(config)}${path}`;

  const headers: Record<string, string> = {
    // SOLE authenticator — smoke-proven (lowercase header works too; the api
    // middleware is case-insensitive).
    "x-api-key": pat,
    accept: "application/json",
  };
  if (body !== undefined) headers["content-type"] = "application/json";

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new PlaneRestError(
      0,
      `upstream fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (response.status === 204) return null;

  const text = await response.text().catch(() => "");
  if (!response.ok) {
    // Surface Plane's auth/authz signals precisely (401 missing/invalid-bearer,
    // 403 invalid-key/non-member/bogus-project, 400 malformed date).
    throw new PlaneRestError(
      response.status,
      `Plane REST ${method} ${path} -> HTTP ${response.status}`,
      text.slice(0, 500),
    );
  }
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    throw new PlaneRestError(
      response.status,
      `failed to parse Plane REST response as JSON: ${err instanceof Error ? err.message : String(err)}`,
      text.slice(0, 500),
    );
  }
}
