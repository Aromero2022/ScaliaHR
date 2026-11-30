"use client";

import { useRef, useState, useTransition } from "react";
import { messages } from "@/lib/i18n/es-MX";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { TextareaField } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import PersonSearch from "@/components/person-search";
import type { InboxActionName } from "@/lib/workflows/inbox";
import { actOnRequest } from "../actions";

const t = messages.inbox;

// D43: each action opens a Dialog (native <dialog>) with its comment; the
// result is a toast, and the page shows the request's new state. The first
// action is the page's one primary (approve, or resubmit for the initiator);
// rejecting and cancelling read as danger, the rest as secondary.
const VARIANT: Record<InboxActionName, "primary" | "secondary" | "danger"> = {
  approve: "primary",
  resubmit: "primary",
  send_back: "secondary",
  delegate: "secondary",
  comment: "secondary",
  reject: "danger",
  cancel: "danger",
};

export default function RequestActions({ requestId, actions }: { requestId: string; actions: InboxActionName[] }) {
  const [current, setCurrent] = useState<InboxActionName | null>(null);

  return (
    <>
      <div className="mt-4 flex flex-wrap gap-3">
        {actions.map((action) => (
          <Button key={action} variant={VARIANT[action]} onClick={() => setCurrent(action)}>
            {t.actions[action]}
          </Button>
        ))}
      </div>
      {/* A new dialog per action: no error or pending state carries over from the last one. */}
      <ActionDialog key={current ?? "none"} requestId={requestId} action={current} onClose={() => setCurrent(null)} />
    </>
  );
}

function ActionDialog({ requestId, action, onClose }: { requestId: string; action: InboxActionName | null; onClose: () => void }) {
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const d = t.dialogs;

  // Esc closes the native dialog even while the action runs; a later result
  // then lands on a dialog that is gone (its key changed) and shows as a toast.
  function close() {
    onClose();
  }

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!action) return;
    const form = new FormData(e.currentTarget);
    const comment = String(form.get("comment") ?? "").trim();
    const toUserId = String(form.get("to_user_id") ?? "");
    if (action === "delegate" && !toUserId) {
      setError(d.delegate_required);
      return;
    }
    if (action === "comment" && !comment) {
      setError(messages.workflowErrors.commentRequired);
      commentRef.current?.focus();
      return;
    }
    const input = {
      requestId,
      ...(comment ? { comment } : {}),
      ...(action === "delegate" ? { toUserId } : {}),
    };
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof actOnRequest>>;
      try {
        result = await actOnRequest(action, input);
      } catch {
        setError(d.failed);
        return;
      }
      if (!result.success) {
        setError(result.error);
        return;
      }
      onClose();
      toast.success(t.done[action]);
      // The opener may be gone from the refreshed page (no action left): the focus goes to its section.
      requestAnimationFrame(() => document.getElementById("request-actions")?.focus());
    });
  }

  return (
    <Dialog open={action !== null} onClose={close} title={action ? d[action] : ""}>
      {action && (
        <form onSubmit={handleSubmit} className="space-y-5" noValidate>
          {action === "delegate" && (
            <div>
              <p className="mb-2 block text-sm font-medium text-fg-muted">
                {d.delegate_to}
                <span aria-hidden="true" className="text-danger-fg"> *</span>
              </p>
              <PersonSearch name="to_user_id" label={d.delegate_search} />
            </div>
          )}
          <TextareaField
            ref={commentRef}
            label={action === "comment" ? d.comment_label : d.comment_optional}
            name="comment"
            rows={3}
            maxLength={4000}
            required={action === "comment"}
            autoFocus={action !== "delegate"}
          />
          {error && (
            <p role="alert" className="text-sm text-danger-fg">
              {error}
            </p>
          )}
          <div className="flex flex-wrap gap-3 pt-1">
            <Button type="submit" className="flex-1" loading={pending}>
              {t.actions[action]}
            </Button>
            <Button variant="secondary" onClick={close} disabled={pending}>
              {d.keep}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}
