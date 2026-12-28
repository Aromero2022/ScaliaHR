"use client";

import { useEffect, useId, useRef, useState } from "react";
import { setTemporaryPasswordAction } from "@/app/(protected)/admin-center/user-accounts/reset/actions";
import PersonSearch from "@/components/person-search";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { messages } from "@/lib/i18n/es-MX";
import { fullReload } from "@/lib/navigation/full-reload";

// D68 (Phase 11 PR 6e-1, decision 15): «Contraseña temporal» in «Cuentas de
// usuario». HR picks a person with the people search, reads what the change
// does in a confirmation, and the action answers the temporary password once:
// the same dialog shows it, with when it expires, and nothing else keeps it
// (no storage, no copy button, no notice). It is shown in groups of four, which
// a screen reader reads one group at a time, and the focus lands on it with
// the password as its description. Only «Listo» closes it (no X, and Esc does
// nothing), so a stray key does not lose it; «Listo» loads the page in full
// with a notice that has no password (fullReload, D70), which also drops it
// from memory. A refused attempt closes the dialog; the refusal is said under
// the button, which names it (aria-describedby), and the focus goes back to
// what opened the dialog (the button, or the search when HR pressed Enter
// there). A request that got no answer may still have set a password: HR
// reads the same message as for Auth's unknown answer.
const t = messages.temporaryPassword;

interface Chosen {
  id: string;
  name: string;
}

interface Created {
  name: string;
  password: string;
  expiresAt: string;
  ownersNotified: boolean;
}

interface TemporaryPasswordFormProps {
  canEdit: boolean;
}

export function TemporaryPasswordForm({ canEdit }: TemporaryPasswordFormProps) {
  const headingId = useId();
  const errorId = useId();
  const passwordLabelId = useId();
  const passwordId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);

  // The password replaces the confirmation: the focus goes to it, so it is read out first.
  useEffect(() => {
    if (created) resultRef.current?.focus();
  }, [created]);

  function open(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const personId = new FormData(event.currentTarget).get("personId");
    const name = formRef.current?.querySelector<HTMLElement>("[data-person-name]")?.textContent ?? "";
    if (typeof personId !== "string" || personId === "") {
      setError(t.errors.invalidInput);
      formRef.current?.querySelector<HTMLInputElement>("input[role=combobox]")?.focus();
      return;
    }
    setError(null);
    setChosen({ id: personId, name });
  }

  async function confirm() {
    if (!chosen || saving) return;
    setSaving(true);
    // No answer (the network, the server): the password may have been set, and it was shown to no one.
    const result = await setTemporaryPasswordAction({ personId: chosen.id }).catch(() => ({
      success: false as const,
      error: t.errors.unknown,
    }));
    setSaving(false);
    if (!result.success) {
      setChosen(null);
      setError(result.error);
      return;
    }
    setCreated({
      name: result.data.personName,
      password: result.data.temporaryPassword,
      expiresAt: result.data.expiresAt,
      ownersNotified: result.data.ownersNotified,
    });
  }

  function close() {
    if (created) {
      fullReload(t.created(created.name));
      return;
    }
    setChosen(null);
  }

  return (
    <section aria-labelledby={headingId} data-glass-card className="space-y-4 rounded-xl border border-line bg-surface p-card">
      <div className="space-y-2">
        <h2 id={headingId} className="text-base font-semibold text-fg">
          {t.heading}
        </h2>
        <p className="text-sm text-fg-muted">{t.intro}</p>
      </div>
      {canEdit ? (
        <form ref={formRef} onSubmit={open} noValidate className="flex flex-wrap items-end gap-3">
          <div className="min-w-0 flex-1 basis-64">
            <span className="text-sm font-medium text-fg">{t.person}</span>
            <PersonSearch
              name="personId"
              label={t.person}
              invalid={error === t.errors.invalidInput}
              describedBy={error === t.errors.invalidInput ? errorId : undefined}
            />
          </div>
          <Button type="submit" className="min-h-11" aria-describedby={error ? errorId : undefined}>
            {t.create}
          </Button>
        </form>
      ) : (
        <p className="rounded-lg border border-line bg-canvas px-4 py-2 text-sm text-fg-muted">{messages.userAccounts.resetViewOnly}</p>
      )}
      {error && (
        <p id={errorId} role="alert" className="text-sm text-danger-fg">
          {error}
        </p>
      )}
      <Dialog
        open={chosen !== null}
        onClose={close}
        title={created ? t.resultHeading(created.name) : t.dialogTitle(chosen?.name ?? "")}
        busy={saving}
        dismissible={created === null}
      >
        {created ? (
          <div className="space-y-4">
            <div
              ref={resultRef}
              role="group"
              tabIndex={-1}
              aria-labelledby={passwordLabelId}
              aria-describedby={passwordId}
              className="space-y-1 focus:outline-none"
            >
              <p id={passwordLabelId} className="text-sm font-medium text-fg">
                {t.resultPasswordLabel}
              </p>
              {/* Groups of four with a margin, not spaces: a copy keeps the password whole. */}
              <code id={passwordId} className="block rounded-lg border border-line bg-canvas px-4 py-3 font-mono text-lg break-all text-fg select-all">
                {(created.password.match(/.{1,4}/g) ?? []).map((group, index) => (
                  <span key={index} className="mr-2 inline-block last:mr-0">
                    {group}
                  </span>
                ))}
              </code>
            </div>
            <p className="text-sm text-fg">{t.showOnce}</p>
            <p className="text-sm text-fg-muted">{t.expires(created.expiresAt)}</p>
            {!created.ownersNotified && (
              <p role="status" className="text-sm text-warning-fg">
                {t.ownersNotNotified}
              </p>
            )}
            <Button className="w-full" onClick={close}>
              {t.done}
            </Button>
          </div>
        ) : (
          <div className="space-y-5">
            <p className="text-sm text-fg">{t.effectsLead}</p>
            <ul className="list-disc space-y-1 pl-5 text-sm text-fg">
              {t.effects.map((effect) => (
                <li key={effect}>{effect}</li>
              ))}
            </ul>
            <div className="flex flex-wrap gap-3 pt-1">
              <Button className="flex-1" onClick={() => void confirm()} loading={saving}>
                {t.confirm}
              </Button>
              <Button variant="secondary" className="flex-1" onClick={close} disabled={saving}>
                {t.cancel}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </section>
  );
}
