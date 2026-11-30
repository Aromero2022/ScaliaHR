"use client";

import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { messages } from "@/lib/i18n/es-MX";
import { confirmUnsubscribe } from "./actions";

// A plain form: it works before (and without) JavaScript, and the action
// redirects to the result, so the token leaves the address bar.
export default function UnsubscribeForm({ token }: { token: string }) {
  const [state, action, pending] = useActionState(confirmUnsubscribe, { error: null });
  return (
    <form action={action} className="space-y-4">
      <input type="hidden" name="t" value={token} />
      {state.error && (
        <p role="alert" className="text-sm text-danger-fg">
          {state.error}
        </p>
      )}
      <Button type="submit" loading={pending}>
        {messages.notifications.unsubscribe.confirm}
      </Button>
    </form>
  );
}
