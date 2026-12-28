"use client";

import { useEffect, useId, useRef, useState } from "react";
import { requestResetLinkAction } from "@/app/(protected)/admin-center/user-accounts/reset-link/actions";
import PersonSearch from "@/components/person-search";
import { BADGE_TONES, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { LoadError } from "@/components/ui/load-error";
import { Table, type Column } from "@/components/ui/table";
import { messages } from "@/lib/i18n/es-MX";
import { fullReload } from "@/lib/navigation/full-reload";

// D68 (Phase 11 PR 6e-2, decisions 14 and 15): «Enlace de restablecimiento»
// in «Cuentas de usuario». HR picks a person with the people search, reads
// what the link does in a confirmation, and the action answers that it was
// asked for: the page loads in full with that notice (fullReload, D70). When
// an Owner could not be told, the dialog says so and stays until «Listo», as
// 6e-1's does: HR has to act on it, and a toast goes away by itself. Its title
// says the link was asked for, and the focus goes to the notice, so it is read
// out (the button that had the focus is gone). The
// worker sends the link; HR never sees it. «Envíos recientes» lists the
// requests of the last 24 hours with their status in words (never by color
// alone, WCAG 1.4.1), why one failed, and when a sent link expires;
// «Actualizar envíos» loads the page again to read it, and says so once it has
// (the load puts the focus at the top otherwise). A refused request closes the
// dialog; the refusal is said under the button, which names it
// (aria-describedby), and the dialog gives the focus back to what opened it.
// No answer at all says that the request may have been made, never that it
// failed. «Enviar enlace» and «Actualizar envíos» are secondary: the page's
// primary action is the temporary password's (one primary per view, 9c).
const t = messages.resetLink;

export type ResetLinkStatus = "queued" | "sent" | "failed";

/** A request as the page hands it over: its status in HR's terms and its times in the tenant's zone. Never a link. */
export interface ResetLinkView {
  id: string;
  personName: string;
  employeeId: string | null;
  requestedAt: string;
  requestedBy: string;
  status: ResetLinkStatus;
  /** Why it failed, in HR's words; null unless it failed. */
  failure: string | null;
  /** When the link that was sent stops working; null unless it was sent. */
  expiresAt: string | null;
}

const TONE: Record<ResetLinkStatus, BadgeTone> = { queued: "info", sent: "success", failed: "danger" };

interface Chosen {
  id: string;
  name: string;
}

interface ResetLinkFormProps {
  canEdit: boolean;
  recent: { links: ResetLinkView[]; error: null } | { links: null; error: string };
}

export function ResetLinkForm({ canEdit, recent }: ResetLinkFormProps) {
  const headingId = useId();
  const recentHeadingId = useId();
  const errorId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A request made while an Owner could not be told: the dialog says it until «Listo».
  const [unnotified, setUnnotified] = useState<string | null>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);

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
    // No answer (the network, the server): the request may have been made; «Envíos recientes» says so after a reload.
    const result = await requestResetLinkAction({ personId: chosen.id }).catch(() => ({
      success: false as const,
      error: t.errors.unknown,
    }));
    if (result.success) {
      if (result.data.ownersNotified) {
        fullReload(t.requested(result.data.personName));
        return;
      }
      setSaving(false);
      setUnnotified(result.data.personName);
      return;
    }
    setSaving(false);
    setChosen(null);
    setError(result.error);
  }

  function close() {
    if (unnotified !== null) {
      fullReload(t.requested(unnotified));
      return;
    }
    setChosen(null);
  }

  const columns: Column<ResetLinkView>[] = [
    {
      key: "person",
      header: t.columns.person,
      cell: (link) => (link.employeeId ? t.personWithNumber(link.personName, link.employeeId) : link.personName),
      className: "px-card py-row font-medium text-fg",
    },
    { key: "requestedAt", header: t.columns.requestedAt, cell: (link) => link.requestedAt },
    { key: "requestedBy", header: t.columns.requestedBy, cell: (link) => link.requestedBy },
    {
      key: "status",
      header: t.columns.status,
      cell: (link) => (
        <div className="space-y-1">
          <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${BADGE_TONES[TONE[link.status]].className}`}>
            {t.status[link.status]}
          </span>
          {link.failure && <p className="text-sm text-fg-muted">{link.failure}</p>}
          {link.expiresAt && <p className="text-sm text-fg-muted">{t.expires(link.expiresAt)}</p>}
        </div>
      ),
    },
  ];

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
            {t.send}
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

      <div className="space-y-3 border-t border-line pt-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <h3 id={recentHeadingId} className="text-sm font-semibold text-fg">
              {t.recentHeading}
            </h3>
            <p className="text-sm text-fg-muted">{t.recentIntro}</p>
          </div>
          <Button variant="secondary" className="min-h-11" onClick={() => fullReload(t.refreshed)}>
            {t.refresh}
          </Button>
        </div>
        {recent.error !== null ? (
          <LoadError message={recent.error} />
        ) : (
          <Table caption={t.recentCaption} columns={columns} rows={recent.links} rowKey={(link) => link.id} empty={t.recentEmpty} />
        )}
      </div>

      <Dialog
        open={chosen !== null}
        onClose={close}
        title={unnotified !== null ? t.requestedTitle(unnotified) : t.dialogTitle(chosen?.name ?? "")}
        busy={saving}
      >
        {unnotified !== null ? (
          <div className="space-y-5">
            <p ref={noticeRef} role="status" tabIndex={-1} className="text-sm text-warning-fg focus:outline-none">
              {t.ownersNotNotified(unnotified)}
            </p>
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
