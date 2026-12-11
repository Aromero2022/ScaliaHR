"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { InputField, SelectField, TextareaField } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { messages } from "@/lib/i18n/es-MX";
import type { ConfigResult } from "@/lib/workflows/config";

// D59 (PR 6): "Nuevo workflow" opens a Dialog (D43) for its name, code,
// object type and description; the new draft opens on its own page. D66
// (PR 5f): the object type is a choice from the closed list.

const t = messages.workflowConfig;

export function CreateWorkflow({
  create,
}: {
  create: (input: unknown) => Promise<ConfigResult<{ definitionId: string }>>;
}) {
  const [open, setOpen] = useState(false);
  // A new form each time it opens (no error or value carries over); closing keeps it mounted, so the
  // native dialog's close() gives the focus back to this button.
  const [session, setSession] = useState(0);
  return (
    <>
      <Button
        onClick={() => {
          setSession((n) => n + 1);
          setOpen(true);
        }}
      >
        {t.newWorkflow}
      </Button>
      <CreateDialog key={session} open={open} onClose={() => setOpen(false)} create={create} />
    </>
  );
}

function CreateDialog({
  open,
  onClose,
  create,
}: {
  open: boolean;
  onClose: () => void;
  create: (input: unknown) => Promise<ConfigResult<{ definitionId: string }>>;
}) {
  const router = useRouter();
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  // Created: the dialog waits for the new draft's page, with nothing left to press.
  const [created, setCreated] = useState(false);
  const [pending, startTransition] = useTransition();
  const nameRef = useRef<HTMLInputElement>(null);
  const c = t.create;

  useEffect(() => {
    if (open) nameRef.current?.focus();
  }, [open]);

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    const form = new FormData(e.currentTarget);
    const input = {
      name: String(form.get("name") ?? ""),
      code: String(form.get("code") ?? ""),
      objectType: String(form.get("object_type") ?? ""),
      description: String(form.get("description") ?? ""),
    };
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof create>>;
      try {
        result = await create(input);
      } catch {
        setError(t.failed);
        return;
      }
      if (!result.success) {
        setError(result.error);
        return;
      }
      setCreated(true);
      toast.success(c.done);
      router.push(`/admin-center/workflows/${result.data.definitionId}`);
    });
  }

  return (
    <Dialog open={open} onClose={onClose} title={c.title} busy={pending || created}>
      <form onSubmit={handleSubmit} className="space-y-5" noValidate>
        <InputField ref={nameRef} label={c.name} name="name" required maxLength={200} autoComplete="off" />
        <InputField
          label={c.code}
          name="code"
          required
          maxLength={63}
          hint={c.codeHint}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          className="font-mono"
        />
        <SelectField label={c.objectType} name="object_type" required hint={c.objectTypeHint} defaultValue="">
          <option value="" disabled>
            {c.objectTypeChoose}
          </option>
          {Object.entries(messages.workflowRequestTypes).map(([type, { module, label }]) => (
            <option key={type} value={type}>
              {`${label} (${module})`}
            </option>
          ))}
        </SelectField>
        <TextareaField label={c.description} name="description" rows={3} maxLength={2000} />
        {error && (
          <p role="alert" className="text-sm text-danger-fg">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-3 pt-1">
          <Button type="submit" className="flex-1" loading={pending || created}>
            {c.submit}
          </Button>
          <Button variant="secondary" onClick={onClose} disabled={pending || created}>
            {t.cancel}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
