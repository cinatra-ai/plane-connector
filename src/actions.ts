"use server";

// Plane connector setup server action.
//
// The setup form (src/plane-setup-form.tsx) posts to `savePlaneSetupAction`, which
// is `connectPlaneAction` in the shape that `useActionState` calls. A "use server"
// action compiles into a SEPARATELY-compiled bundle and cannot close over the
// render-time host `ctx`, so it resolves the host-bound deps slot (getPlaneDeps(), bound at register(ctx) activation) — the SAME slot
// the REST layer and MCP handlers use. Authorization is enforced FIRST via the
// host-injected action guard (requireExtensionAction): a `manage` (admin) gate,
// matching the sibling connectors' setup actions. The guard fails closed on a
// denied/absent actor, so a directly-POSTed action can never bypass the page.
//
// A refused save is an ANSWER of the action, not an error: the application hides the
// text of an error that a server action throws, and shows its error page instead. A
// missing right and a failure that the person cannot act on are still thrown.

import { isDeepStrictEqual } from "node:util";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireExtensionAction } from "@cinatra-ai/sdk-extensions";
import { getPlaneDeps, settingsMark, type PlaneInstanceConfig } from "./deps";
import {
  assertPlaneInstanceAnswers,
  decryptPlanePat,
  PlaneConfigError,
  PlaneRestError,
  trimTrailingSlashes,
} from "./plane-rest-call";

const PACKAGE_ID = "@cinatra-ai/plane-connector";
const SETUP_PAGE_PATH = "/connectors/cinatra-ai/plane-connector/setup";

// Single-instance connector: one stored instance-config row. `instanceId` is an
// internal tag that ALSO binds the encrypted PAT — it is the AES-GCM additional-
// authenticated-data used at BOTH encrypt (here) and decrypt (plane-rest-call
// resolveInstance). A pre-existing instance therefore keeps its own instanceId
// so a reused PAT envelope stays decryptable.
const DEFAULT_INSTANCE_ID = "plane-default";

// The sentences of a refused save. None of them carries a word of Plane's answer.
const CHANGED_MEANWHILE =
  "The settings were changed meanwhile. Nothing was saved. Load the page again to see them. If you save again now, this form replaces them.";
const TOKEN_REQUIRED =
  "An API token is required to connect a Plane instance. Mint a user-level token in Plane (Profile → API Tokens) and paste it here.";
const TOKEN_UNREADABLE = "The stored Plane API token cannot be read. Paste a token into the API token field.";
const TOKEN_EMPTIED = "The API token field is empty again, so paste the token once more.";

/** What a failed question to Plane means for the person. Anything else is thrown on. */
function planeRefusal(error: unknown): string {
  // The workspace or the project is a name that cannot be a part of an address.
  if (error instanceof PlaneConfigError) return error.message;
  if (!(error instanceof PlaneRestError)) throw error;
  switch (error.status) {
    case 0:
      return "Plane did not answer. Check the base URL and that Plane is running. A redirect is not followed, so enter the final address.";
    case 200:
      return "The answer was not a Plane list of work items. Check the base URL.";
    case 401:
    case 403:
      return "Plane did not accept the API token for this workspace and project. Check the token, the workspace slug and the project id.";
    case 404:
      return "Plane found nothing at this address. Check the base URL, the workspace slug and the project id.";
    default:
      return `Plane answered with HTTP ${error.status}. Check the base URL, or try again later.`;
  }
}

/** Why a save was refused, and what the form keeps. Never the token. */
export type PlaneSaveRefusal = {
  sentence: string;
  /** The mark of the page at the press that was refused. */
  drawnWith: string;
  /** The mark of the settings that are stored at the refusal, for the next save of this form. */
  storedMark: string;
  baseUrl: string;
  workspaceSlug: string;
  projectId: string;
};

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
 * it was opened with, validate the input, ask Plane with exactly these values, encrypt
 * the PAT via the host secretsCodec, persist the instance config through the
 * already-wired saveInstanceConfig and answer null. A refused save answers why: nothing is stored
 * when the input is refused, when Plane does not answer, or when the stored settings
 * changed since the form was opened or while Plane was asked. On update, a
 * blank token field keeps the stored (encrypted) PAT, but only for the address it
 * was stored with: a changed address needs the token again. The PAT is never
 * stored in plaintext.
 */
export async function connectPlaneAction(formData: FormData): Promise<PlaneSaveRefusal | null> {
  await requireExtensionAction(PACKAGE_ID, "manage");

  const deps = getPlaneDeps();
  const existing = await deps.loadInstanceConfig();

  const field = (name: string) => String(formData.get(name) ?? "");
  const rawToken = formData.get("apiToken");
  const token = typeof rawToken === "string" ? rawToken.trim() : "";
  const refuse = (sentence: string, stored = existing): PlaneSaveRefusal => ({
    sentence: token ? `${sentence} ${TOKEN_EMPTIED}` : sentence,
    drawnWith: field("drawnWith"),
    storedMark: settingsMark(stored),
    baseUrl: field("baseUrl"),
    workspaceSlug: field("workspaceSlug"),
    projectId: field("projectId"),
  });

  // The form shows the settings it was opened with. With others stored by now, or
  // without the mark, none of its values are used, nor judged.
  if (formData.get("openedWith") !== settingsMark(existing)) return refuse(CHANGED_MEANWHILE);

  const parsed = connectSchema.safeParse({
    baseUrl: field("baseUrl"),
    workspaceSlug: field("workspaceSlug"),
    projectId: field("projectId"),
    apiToken: token,
  });
  if (!parsed.success) return refuse(parsed.error.issues[0].message);
  const input = parsed.data;

  // Preserve an existing instance's id so a reused PAT envelope's AAD matches.
  const instanceId = existing?.instanceId ?? DEFAULT_INSTANCE_ID;

  // Normalize: strip trailing slashes (projectBase re-appends the REST path).
  const baseUrl = trimTrailingSlashes(input.baseUrl);

  let pat: string;
  let encryptedPat: PlaneInstanceConfig["encryptedPat"];
  if (token.length > 0) {
    pat = token;
    // AAD = instanceId (mirrors the decrypt binding in resolveInstance).
    encryptedPat = deps.secretsCodec.encryptSecret(token, instanceId);
  } else if (existing && trimTrailingSlashes(existing.baseUrl) === baseUrl) {
    try {
      pat = decryptPlanePat(existing);
    } catch (error) {
      if (!(error instanceof PlaneConfigError)) throw error;
      return refuse(TOKEN_UNREADABLE);
    }
    encryptedPat = existing.encryptedPat;
  } else {
    return refuse(TOKEN_REQUIRED);
  }

  const config: PlaneInstanceConfig = {
    instanceId,
    baseUrl,
    workspaceSlug: input.workspaceSlug,
    projectId: input.projectId,
    encryptedPat,
    updatedAt: new Date().toISOString(),
  };

  try {
    await assertPlaneInstanceAnswers(config, pat);
  } catch (error) {
    return refuse(planeRefusal(error));
  }
  // Another save can land while Plane is asked, and this one would write its older
  // values over it. The host keeps settings it has read for up to ten seconds in
  // each process, so a save in another process can still be missed.
  const stored = await deps.loadInstanceConfig();
  if (!isDeepStrictEqual(stored, existing)) return refuse(CHANGED_MEANWHILE, stored);
  await deps.saveInstanceConfig(config);
  // Without this the application answers a save without drawing the page again.
  revalidatePath(SETUP_PAGE_PATH);
  return null;
}

/** `connectPlaneAction` as `useActionState` calls it, so that the form also posts
 *  before the page's script has run. */
export async function savePlaneSetupAction(
  _previous: PlaneSaveRefusal | null,
  formData: FormData,
): Promise<PlaneSaveRefusal | null> {
  return connectPlaneAction(formData);
}
