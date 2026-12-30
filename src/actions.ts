"use server";

// Plane connector setup server action.
//
// The setup page (src/plane-setup-impl.tsx) binds `connectPlaneAction` to its
// <form>. A "use server" action compiles into a SEPARATELY-compiled bundle and
// cannot close over the render-time host `ctx`, so it resolves the host-bound
// deps slot (getPlaneDeps(), bound at register(ctx) activation) — the SAME slot
// the REST layer and MCP handlers use. Authorization is enforced FIRST via the
// host-injected action guard (requireExtensionAction): a `manage` (admin) gate,
// matching the sibling connectors' setup actions. The guard fails closed on a
// denied/absent actor, so a directly-POSTed action can never bypass the page.

import { isDeepStrictEqual } from "node:util";

import { z } from "zod";
import { requireExtensionAction } from "@cinatra-ai/sdk-extensions";
import { getPlaneDeps, settingsMark, type PlaneInstanceConfig } from "./deps";
import { assertPlaneInstanceAnswers, decryptPlanePat, trimTrailingSlashes } from "./plane-rest-call";

const PACKAGE_ID = "@cinatra-ai/plane-connector";

// Single-instance connector: one stored instance-config row. `instanceId` is an
// internal tag that ALSO binds the encrypted PAT — it is the AES-GCM additional-
// authenticated-data used at BOTH encrypt (here) and decrypt (plane-rest-call
// resolveInstance). A pre-existing instance therefore keeps its own instanceId
// so a reused PAT envelope stays decryptable.
const DEFAULT_INSTANCE_ID = "plane-default";

const CHANGED_MEANWHILE =
  "The settings were changed meanwhile. Nothing was saved. Load the page again, then try again.";

const connectSchema = z.object({
  baseUrl: z
    .string()
    .trim()
    .min(1, "Base URL is required.")
    .refine((value) => {
      try {
        const url = new URL(value);
        // http is INTENTIONALLY allowed: self-hosted Plane CE commonly runs over
        // http on a private network, and the REST layer already accepts it
        // (plane-rest-call). Forcing https would break the documented
        // self-hosted path.
        // The REST path is appended to it, so a query or a fragment would swallow it.
        return (url.protocol === "https:" || url.protocol === "http:") && !/[?#]/.test(value);
      } catch {
        return false;
      }
    }, "Enter a valid http(s) base URL, for example https://plane.example.com"),
  workspaceSlug: z.string().trim().min(1, "Workspace slug is required."),
  projectId: z.string().trim().min(1, "Project id is required."),
  // Optional on update: leave blank to keep the stored token.
  apiToken: z.string().optional(),
});

/**
 * Connect (or update) the Plane instance from the setup form: compare the settings
 * it was opened with, validate the input, ask Plane with exactly these values, encrypt the PAT via the host
 * secretsCodec, and persist the instance config through the already-wired
 * saveInstanceConfig. When Plane does not answer, or the stored settings changed
 * since the form was opened or while Plane was asked, nothing is stored. On update, a
 * blank token field keeps the stored (encrypted) PAT, but only for the address it
 * was stored with: a changed address needs the token again. The PAT is never
 * stored in plaintext.
 */
export async function connectPlaneAction(formData: FormData): Promise<void> {
  await requireExtensionAction(PACKAGE_ID, "manage");

  const deps = getPlaneDeps();
  const existing = await deps.loadInstanceConfig();
  // The form shows the settings it was opened with. With others stored by now, or
  // without the mark, none of its values are used, nor judged.
  if (formData.get("openedWith") !== settingsMark(existing)) throw new Error(CHANGED_MEANWHILE);

  const rawToken = formData.get("apiToken");
  const input = connectSchema.parse({
    baseUrl: String(formData.get("baseUrl") ?? ""),
    workspaceSlug: String(formData.get("workspaceSlug") ?? ""),
    projectId: String(formData.get("projectId") ?? ""),
    apiToken: typeof rawToken === "string" ? rawToken : undefined,
  });

  // Preserve an existing instance's id so a reused PAT envelope's AAD matches.
  const instanceId = existing?.instanceId ?? DEFAULT_INSTANCE_ID;

  // Normalize: strip trailing slashes (projectBase re-appends the REST path).
  const baseUrl = trimTrailingSlashes(input.baseUrl);

  const token = (input.apiToken ?? "").trim();
  let pat: string;
  let encryptedPat: PlaneInstanceConfig["encryptedPat"];
  if (token.length > 0) {
    pat = token;
    // AAD = instanceId (mirrors the decrypt binding in resolveInstance).
    encryptedPat = deps.secretsCodec.encryptSecret(token, instanceId);
  } else if (existing && trimTrailingSlashes(existing.baseUrl) === baseUrl) {
    pat = decryptPlanePat(existing);
    encryptedPat = existing.encryptedPat;
  } else {
    throw new Error(
      "An API token is required to connect a Plane instance. Mint a user-level token in Plane (Profile → API Tokens) and paste it here.",
    );
  }

  const config: PlaneInstanceConfig = {
    instanceId,
    baseUrl,
    workspaceSlug: input.workspaceSlug,
    projectId: input.projectId,
    encryptedPat,
    updatedAt: new Date().toISOString(),
  };

  await assertPlaneInstanceAnswers(config, pat);
  // Another save can land while Plane is asked, and this one would write its older
  // values over it. The host keeps settings it has read for up to ten seconds in
  // each process, so a save in another process can still be missed.
  if (!isDeepStrictEqual(await deps.loadInstanceConfig(), existing)) {
    throw new Error(CHANGED_MEANWHILE);
  }
  await deps.saveInstanceConfig(config);
}
