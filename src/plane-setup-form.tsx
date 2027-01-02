"use client";

// The setup form of the Plane connector, with the answer to a refused save.
//
// A refused save leaves the form in place: the sentence stands at the top of the card
// and shows as a toast, and the typed address, workspace and project stay in their
// fields. The token field is empty again; the token never comes back.
//
// The form sends two marks: `openedWith` is the one the action compares with the
// stored settings, and `drawnWith` is the one of the page as it stands. After
// "changed meanwhile" they differ, and the answer is matched by the second.

import { useActionState, useEffect, useState, type ReactNode } from "react";

import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  CardContent,
  Input,
} from "@cinatra-ai/design-primitives";
import { toast } from "@cinatra-ai/sdk-ui/toast";
import { savePlaneSetupAction } from "./actions";

const NOT_SAVED = "The Plane settings were not saved";

export type PlaneSetupFormProps = {
  /** The mark of the settings that the page shows. */
  mark: string;
  isConnected: boolean;
  /** The stored values of the three fields, empty without settings. */
  baseUrl: string;
  workspaceSlug: string;
  projectId: string;
  /** What stands between the message and the form. */
  children?: ReactNode;
};

export function PlaneSetupForm({ mark, isConnected, children, ...stored }: PlaneSetupFormProps) {
  const [refusal, save, pending] = useActionState(savePlaneSetupAction, null);
  // Once for each refused save: every answer is a new object.
  useEffect(() => {
    // `copyText`: the Copy button of the toast would otherwise copy the title alone.
    if (refusal) toast.error(NOT_SAVED, { description: refusal.sentence, copyText: refusal.sentence });
  }, [refusal]);

  // The message, the typed values and the mark of the answer hold for the page that
  // was refused, and for that page refreshed to the settings the answer saw.
  const kept = refusal && (mark === refusal.drawnWith || mark === refusal.storedMark) ? refusal : null;
  const shown = kept ?? stored;
  // With other settings that no answer covers, the form starts anew, so that their
  // mark never stands beside values typed over older ones. A covered refresh keeps
  // the key, and with it what was typed since the answer.
  const [formKey, setFormKey] = useState(mark);
  if (!kept && formKey !== mark) setFormKey(mark);

  return (
    <CardContent className="flex flex-col gap-6">
      {kept ? (
        <Alert variant="destructive">
          <AlertTitle>{NOT_SAVED}</AlertTitle>
          <AlertDescription>{kept.sentence}</AlertDescription>
        </Alert>
      ) : null}

      {children}

      <form key={formKey} action={save} className="flex flex-col gap-4">
        <Input type="hidden" name="openedWith" value={kept ? kept.storedMark : mark} />
        <Input type="hidden" name="drawnWith" value={mark} />
        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="plane-base-url"
            className="text-sm font-medium text-foreground"
          >
            Base URL
          </label>
          <Input
            id="plane-base-url"
            name="baseUrl"
            type="url"
            inputMode="url"
            autoComplete="off"
            placeholder="https://plane.example.com"
            defaultValue={shown.baseUrl}
            required
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="plane-workspace-slug"
            className="text-sm font-medium text-foreground"
          >
            Workspace slug
          </label>
          <Input
            id="plane-workspace-slug"
            name="workspaceSlug"
            autoComplete="off"
            placeholder="acme"
            defaultValue={shown.workspaceSlug}
            required
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="plane-project-id"
            className="text-sm font-medium text-foreground"
          >
            Project id
          </label>
          <Input
            id="plane-project-id"
            name="projectId"
            autoComplete="off"
            placeholder="the project UUID from its Plane URL"
            defaultValue={shown.projectId}
            required
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="plane-api-token"
            className="text-sm font-medium text-foreground"
          >
            API token
          </label>
          <Input
            id="plane-api-token"
            name="apiToken"
            type="password"
            autoComplete="off"
            placeholder={
              isConnected
                ? "Leave blank to keep the stored token"
                : "plane_api_..."
            }
            required={!isConnected}
          />
          <span className="text-xs text-muted-foreground">
            User-level Plane API token (begins with plane_api_). Stored
            encrypted at rest; never displayed after saving.
          </span>
        </div>

        <div>
          {/* A second press before the answer would be refused as a change meanwhile. */}
          <Button type="submit" disabled={pending}>
            Save
          </Button>
        </div>
      </form>
    </CardContent>
  );
}
