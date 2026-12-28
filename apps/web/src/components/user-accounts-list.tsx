"use client";

import { useEffect, useId, useRef, useState } from "react";
import { unlockAccountAction } from "@/app/(protected)/admin-center/user-accounts/actions";
import { Button } from "@/components/ui/button";
import { Table, type Column } from "@/components/ui/table";
import { messages } from "@/lib/i18n/es-MX";
import { fullReload } from "@/lib/navigation/full-reload";

// D68 (Phase 11 PR 6d-1, item 7b): «Cuentas de usuario». Each locked account
// with until when, and for an editor its «Desbloquear». An unlock loads the
// page in full with its notice (fullReload, D70), so the list shows what the
// database holds, even when the lock had already ended. A refused unlock is
// said under the list (role="alert") and the focus goes back to the button
// that tried it, which names the refusal (aria-describedby).
const t = messages.userAccounts;

/** A locked account as the page hands it over: the times already in the tenant's zone. */
export interface LockedAccountView {
  userId: string;
  name: string;
  employeeId: string | null;
  lockedUntil: string;
}

interface UserAccountsListProps {
  accounts: LockedAccountView[];
  canEdit: boolean;
}

export function UserAccountsList({ accounts, canEdit }: UserAccountsListProps) {
  const headingId = useId();
  const errorId = useId();
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ userId: string; error: string } | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());

  // A refused unlock: the focus goes back to its button, enabled again, which names the alert.
  useEffect(() => {
    if (failed && busy === null) buttons.current.get(failed.userId)?.focus();
  }, [failed, busy]);

  async function unlock(account: LockedAccountView) {
    setBusy(account.userId);
    setFailed(null);
    const result = await unlockAccountAction({ userId: account.userId }).catch(() => ({
      success: false as const,
      error: t.errors.unlockError,
    }));
    if (result.success) {
      fullReload(result.data.unlocked ? t.unlocked(account.name) : t.notLocked(account.name));
      return;
    }
    setFailed({ userId: account.userId, error: result.error });
    setBusy(null);
  }

  const columns: Column<LockedAccountView>[] = [
    { key: "name", header: t.name, cell: (a) => a.name, className: "px-card py-row font-medium text-fg" },
    { key: "employeeId", header: t.employeeId, cell: (a) => a.employeeId ?? t.noNumber },
    { key: "lockedUntil", header: t.lockedUntil, cell: (a) => a.lockedUntil },
  ];
  if (canEdit) {
    columns.push({
      key: "actions",
      header: t.actions,
      action: true,
      className: "px-card py-row text-right",
      cell: (a) => (
        <Button
          ref={(node) => {
            if (node) buttons.current.set(a.userId, node);
            else buttons.current.delete(a.userId);
          }}
          variant="secondary"
          aria-label={t.unlockLabel(a.name)}
          aria-describedby={failed?.userId === a.userId ? errorId : undefined}
          loading={busy === a.userId}
          disabled={busy !== null && busy !== a.userId}
          onClick={() => void unlock(a)}
          className="min-h-11"
        >
          {t.unlock}
        </Button>
      ),
    });
  }

  return (
    <section aria-labelledby={headingId} data-glass-card className="space-y-4 rounded-xl border border-line bg-surface py-card">
      <div className="space-y-2 px-card">
        <h2 id={headingId} className="text-base font-semibold text-fg">
          {t.heading}
        </h2>
        <p className="text-sm text-fg-muted">{t.intro}</p>
      </div>
      <Table caption={t.heading} columns={columns} rows={accounts} rowKey={(a) => a.userId} empty={t.empty} />
      {failed && (
        <p id={errorId} role="alert" className="px-card text-sm text-danger-fg">
          {failed.error}
        </p>
      )}
    </section>
  );
}
