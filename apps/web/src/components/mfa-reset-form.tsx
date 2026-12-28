"use client";

import { useEffect, useId, useRef, useState } from "react";
import { resetMfaAction } from "@/app/(protected)/admin-center/user-accounts/mfa-reset/actions";
import PersonSearch from "@/components/person-search";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { messages } from "@/lib/i18n/es-MX";
import { fullReload } from "@/lib/navigation/full-reload";

// D68 (Phase 11 PR 6e-3): «Restablecer MFA» in «Cuentas de usuario». HR picks
// a person with the people search, reads what the reset does in a
// confirmation (whoever signs in next with the password sets up the new
// method), and the page loads in full with the notice that it was done
// (fullReload, D70). When an Owner or the person could not be told, the
// dialog says so and stays until «Listo» (no X, no Esc), as 6e-1's does: HR
// has to act on it. Its title says it was done, and the focus goes to the notice, so
// it is read out. A refused reset closes the dialog; the refusal is said under
// the button, which names it (aria-describedby), and the dialog gives the
// focus back to what opened it. No answer at all says the reset may have
// happened, never that it failed. «Restablecer MFA» is secondary: the page's
// primary action is the temporary password's (one primary per view, 9c).
const t = messages.mfaReset;

interface Chosen {
  id: string;
  name: string;
}

interface Unnotified {
  name: string;
  owners: boolean;
  person: boolean;
}

export function MfaResetForm({ canEdit }: { canEdit: boolean }) {
  const headingId = useId();
  const errorId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A reset done while an Owner or the person could not be told: the dialog says it until «Listo».
  const [unnotified, setUnnotified] = useState<Unnotified | null>(null);
  const noticeRef = useRef<HTMLDivElement>(null);

  // The notice replaces the confirmation: the focus goes to it, so it is read out first (6e-1's pattern).
  useEffect(() => {
    if (unnotified !== null) noticeRef.current?.focus();
  }, [unnotified]);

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
    // No answer (the network, the server): the reset may have happened.
    const result = await resetMfaAction({ personId: chosen.id }).catch(() => ({
      success: false as const,
      error: t.errors.unknown,
    }));
    if (result.success) {
      const { personName, ownersNotified, personNotified } = result.data;
      if (ownersNotified && personNotified) {
        fullReload(t.done(personName));
        return;
      }
      setSaving(false);
      setUnnotified({ name: personName, owners: !ownersNotified, person: !personNotified });
      return;
    }
    setSaving(false);
    setChosen(null);
    setError(result.error);
  }

  function close() {
    if (unnotified !== null) {
      fullReload(t.done(unnotified.name));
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
          <Button type="submit" variant="secondary" className="min-h-11" aria-describedby={error ? errorId : undefined}>
            {t.reset}
          </Button>
        </form>
      ) : (
        <p className="rounded-lg border border-line bg-canvas px-4 py-2 text-sm text-fg-muted">{t.viewOnly}</p>
      )}
      {error && (
        <p id={errorId} role="alert" className="text-sm text-danger-fg">
          {error}
        </p>
      )}

      <Dialog
        open={chosen !== null}
        onClose={close}
        title={unnotified !== null ? t.doneTitle(unnotified.name) : t.dialogTitle(chosen?.name ?? "")}
        busy={saving}
        dismissible={unnotified === null}
      >
        {unnotified !== null ? (
          <div className="space-y-5">
            <div ref={noticeRef} role="status" tabIndex={-1} className="space-y-2 text-sm text-warning-fg focus:outline-none">
              {unnotified.owners && <p>{t.ownersNotNotified}</p>}
              {unnotified.person && <p>{t.personNotNotified}</p>}
            </div>
            <Button className="w-full" onClick={close}>
              {t.ok}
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
              <Button variant="secondary" className="flex-1" onClick={() => setChosen(null)} disabled={saving}>
                {t.cancel}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </section>
  );
}
