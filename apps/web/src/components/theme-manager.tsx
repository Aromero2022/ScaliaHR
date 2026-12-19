"use client";

import { useState } from "react";
import {
  publishThemeAction,
  resetThemeAction,
  restoreThemeVersionAction,
  saveThemeDraftAction,
  type ThemeActionResult,
} from "@/app/(protected)/admin-center/theme/actions";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Table, type Column } from "@/components/ui/table";
import { messages } from "@/lib/i18n/es-MX";
import { fullReload } from "@/lib/navigation/full-reload";
import type { PresetId } from "@/lib/theme/tokens";

// D18 (Phase 11, PR 7c): «Tema». The administrator picks a preset and the
// login opt-in, saves them as the draft and publishes it; a retired version is
// restored as a new one, and «Volver al tema predeterminado» retires the
// published version so the tenant uses Clean. The preset names and every date
// come from the server (the browser formats no date, D42, and imports no
// preset but Clean, D40). Every saved change loads the page in full
// (fullReload, D70): the action revalidated the tenant's cached theme, and the
// whole page shows the new one, its notice said once it has loaded.
const t = messages.themeManager;

const CARD = "space-y-5 rounded-xl border border-line bg-surface p-6";
const RADIO = "h-4 w-4 shrink-0 border-control bg-surface-raised text-accent-fg focus:ring-focus";
const CHECK = "h-4 w-4 shrink-0 rounded-sm border-control bg-surface-raised text-accent-fg focus:ring-focus";

/** A version as the screen shows it: its preset's name, its files and its date, already formatted on the server. */
export interface ThemeVersionView {
  id: string;
  version: number;
  status: "published" | "retired";
  presetLabel: string;
  loginBrand: boolean;
  files: string;
  restoredFrom: number | null;
  when: string;
}

export interface ThemeDraftView {
  id: string;
  version: number;
  updatedAt: string;
  presetId: PresetId;
  loginBrand: boolean;
}

export interface ThemeManagerProps {
  presets: readonly { id: PresetId; label: string }[];
  published: (ThemeVersionView & { presetId: PresetId }) | null;
  draft: ThemeDraftView | null;
  history: readonly ThemeVersionView[];
  canEdit: boolean;
}

type Pending = "save" | "publish" | "restore" | "reset";
type DialogState = { kind: "publish" } | { kind: "reset" } | { kind: "restore"; id: string; version: number } | null;

export function ThemeManager({ presets, published, draft, history, canEdit }: ThemeManagerProps) {
  const [presetId, setPresetId] = useState<PresetId>(draft?.presetId ?? published?.presetId ?? "clean");
  const [loginBrand, setLoginBrand] = useState(draft?.loginBrand ?? published?.loginBrand ?? false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = pending !== null;
  // Without a draft there is nothing to publish until a save starts one.
  const dirty = draft !== null && (presetId !== draft.presetId || loginBrand !== draft.loginBrand);

  async function run(kind: Pending, action: () => Promise<ThemeActionResult>) {
    setPending(kind);
    setError(null);
    const result = await action().catch(() => ({ success: false as const, error: t.errors.saveError }));
    if (result.success) {
      fullReload(result.data.message);
      return;
    }
    setError(result.error);
    setPending(null);
    setDialog(null);
  }

  const columns: Column<ThemeVersionView>[] = [
    { key: "version", header: t.columns.version, cell: (row) => row.version },
    {
      key: "preset",
      header: t.columns.preset,
      cell: (row) => (
        <>
          {row.presetLabel}
          {row.restoredFrom !== null && <span className="block text-xs text-fg-muted">{t.restoredFrom(row.restoredFrom)}</span>}
        </>
      ),
    },
    { key: "login-brand", header: t.columns.loginBrand, cell: (row) => (row.loginBrand ? t.yes : t.no) },
    { key: "status", header: t.columns.status, cell: (row) => t.statusNames[row.status] },
    { key: "date", header: t.columns.date, cell: (row) => row.when },
  ];
  if (canEdit) {
    columns.push({
      key: "actions",
      header: t.columns.actions,
      action: true,
      cell: (row) =>
        row.status === "retired" ? (
          <Button variant="secondary" disabled={busy} onClick={() => setDialog({ kind: "restore", id: row.id, version: row.version })}>
            {t.restore(row.version)}
          </Button>
        ) : null,
    });
  }

  return (
    <div className="space-y-6">
      <section aria-labelledby="theme-published" className={CARD}>
        <h2 id="theme-published" className="text-base font-semibold text-fg">
          {t.publishedHeading}
        </h2>
        <div className="space-y-1 text-sm text-fg">
          <p>{published ? t.publishedStatus(published.version, published.presetLabel) : t.cleanStatus}</p>
          <p className="text-fg-muted">{published?.loginBrand ? t.loginBrandOn : t.loginBrandOff}</p>
          {published && <p className="text-fg-muted">{published.files}</p>}
        </div>
        {canEdit && published && (
          <Button variant="secondary" disabled={busy} onClick={() => setDialog({ kind: "reset" })}>
            {t.reset}
          </Button>
        )}
      </section>

      {!canEdit && draft && (
        <section aria-labelledby="theme-draft" className={CARD}>
          <h2 id="theme-draft" className="text-base font-semibold text-fg">
            {t.draftHeading}
          </h2>
          <div className="space-y-1 text-sm text-fg">
            <p>{t.draftStatus(draft.version)}</p>
            <p className="text-fg-muted">
              {t.draftSummary(presets.find((preset) => preset.id === draft.presetId)?.label ?? draft.presetId, draft.loginBrand)}
            </p>
          </div>
        </section>
      )}

      {canEdit && (
        <section aria-labelledby="theme-draft" className={CARD}>
          <h2 id="theme-draft" className="text-base font-semibold text-fg">
            {t.draftHeading}
          </h2>
          <p className="text-sm text-fg-muted">{draft ? t.draftStatus(draft.version) : t.noDraft}</p>
          <fieldset>
            <legend className="mb-1 text-sm font-medium text-fg-muted">{t.presetLegend}</legend>
            {presets.map((preset) => (
              <label key={preset.id} className="flex min-h-11 items-center gap-3 text-sm text-fg">
                <input
                  type="radio"
                  name="theme-preset"
                  value={preset.id}
                  checked={presetId === preset.id}
                  onChange={() => setPresetId(preset.id)}
                  className={RADIO}
                />
                <span>{preset.label}</span>
              </label>
            ))}
          </fieldset>
          <div className="space-y-1">
            <label className="flex min-h-11 items-center gap-3 text-sm text-fg">
              <input
                type="checkbox"
                checked={loginBrand}
                onChange={(e) => setLoginBrand(e.target.checked)}
                aria-describedby="theme-login-brand-hint"
                className={CHECK}
              />
              <span>{t.loginBrandLabel}</span>
            </label>
            <p id="theme-login-brand-hint" className="text-xs text-fg-subtle">
              {t.loginBrandHint}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              loading={pending === "save"}
              disabled={busy}
              onClick={() =>
                void run("save", () =>
                  saveThemeDraftAction({ draft: draft ? { id: draft.id, updatedAt: draft.updatedAt } : null, presetId, loginBrand }),
                )
              }
            >
              {t.save}
            </Button>
            {draft && (
              // Unsaved changes: aria-disabled, not disabled, so the button is still reached and says why it waits.
              <Button
                variant="secondary"
                disabled={busy}
                aria-disabled={dirty || undefined}
                aria-describedby={dirty ? "theme-unsaved" : undefined}
                className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-surface"
                onClick={() => {
                  if (!dirty) setDialog({ kind: "publish" });
                }}
              >
                {t.publish}
              </Button>
            )}
            {draft && dirty && (
              <p id="theme-unsaved" className="basis-full text-sm text-fg-muted">
                {t.unsavedBeforePublish}
              </p>
            )}
          </div>
        </section>
      )}

      {error && !dialog && (
        <p role="alert" className="text-sm text-danger-fg">
          {error}
        </p>
      )}

      <section aria-labelledby="theme-history" className="space-y-3">
        <h2 id="theme-history" className="text-base font-semibold text-fg">
          {t.historyHeading}
        </h2>
        <Table caption={t.historyCaption} columns={columns} rows={[...history]} rowKey={(row) => row.id} empty={t.historyEmpty} />
      </section>

      <ConfirmDialog
        state={dialog}
        busy={busy}
        onClose={() => setDialog(null)}
        onConfirm={(state) => {
          if (state.kind === "publish" && draft) {
            void run("publish", () => publishThemeAction({ id: draft.id, updatedAt: draft.updatedAt }));
          } else if (state.kind === "restore") {
            void run("restore", () => restoreThemeVersionAction({ versionId: state.id, publishedId: published?.id ?? null }));
          } else if (state.kind === "reset" && published) {
            void run("reset", () => resetThemeAction({ publishedId: published.id }));
          }
        }}
      />
    </div>
  );
}

function ConfirmDialog({
  state,
  busy,
  onClose,
  onConfirm,
}: {
  state: DialogState;
  busy: boolean;
  onClose: () => void;
  onConfirm: (state: NonNullable<DialogState>) => void;
}) {
  const text =
    state?.kind === "restore"
      ? { ...t.restoreDialog, title: t.restoreDialog.title(state.version) }
      : state?.kind === "reset"
        ? t.resetDialog
        : t.publishDialog;
  return (
    <Dialog open={state !== null} onClose={onClose} title={text.title} busy={busy}>
      <div className="space-y-5">
        <p className="text-sm text-fg-muted">{text.body}</p>
        <div className="flex flex-wrap gap-3 pt-1">
          <Button
            variant={state?.kind === "reset" ? "danger" : "primary"}
            className="flex-1"
            loading={busy}
            onClick={() => state && onConfirm(state)}
          >
            {text.submit}
          </Button>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            {t.cancel}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
