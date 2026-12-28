"use client";

import { useEffect, useRef, useState } from "react";
import { messages } from "@/lib/i18n/es-MX";
import { Button } from "@/components/ui/button";
import { BADGE_TONES, type BadgeTone } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { LoadError } from "@/components/ui/load-error";
import type { TenantModule } from "@/lib/tenant/module-flags";
import type { ModuleState, ModuleView } from "@/lib/tenant/modules-view";
import { setModuleAction, type ModuleActionResult } from "@/app/(protected)/admin-center/modules/actions";

// D64 (Phase 11, PR 3b): «Módulos activos», as SuccessFactors' Provisioning
// splits it: the provider licenses, the company turns on or off what it has
// licensed. EC is the base module and has no switch; a module without license
// is shown and cannot be turned on. Turning one off asks in the Dialog of D43.
// The switch returns the modules as saved, shown in place (no revalidation,
// rule of PR 103); the database's guard decides.

const p = messages.modulesPage;
const e = p.errors;

const TONES: Record<ModuleState, BadgeTone> = { active: "success", inactive: "neutral", unlicensed: "warning" };

const switchId = (module: TenantModule) => `module-switch-${module}`;
const rowId = (module: TenantModule) => `module-${module}`;
const CONFIRM_ID = "module-deactivate-confirm";

interface Props {
  initialModules: ModuleView[];
  /** D45: the request id message when the list could not be read. */
  loadError: string | null;
  /** admin.manage_modules (edit): without it the list is read-only. */
  canEdit: boolean;
  /** The menu entries each module's switch hides, by the nav's labels. */
  screens: Record<TenantModule, string[]>;
}

/** «Desempeño y metas, Aprendizaje» from the modules' codes. */
function names(modules: ModuleView[], codes: TenantModule[]): string {
  return codes.map((code) => modules.find((m) => m.module === code)?.name ?? code).join(p.namesJoin);
}

export default function ModuleManager({ initialModules, loadError, canEdit, screens }: Props) {
  const [modules, setModules] = useState(initialModules);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<TenantModule | null>(null);
  const [deactivating, setDeactivating] = useState<ModuleView | null>(null);
  const focusAfter = useRef<TenantModule | null>(null);
  const toast = useToast();

  // After a switch the focus goes to the module's new switch, or to its row
  // when it has none now (a dependent turned on, the list not read again).
  useEffect(() => {
    if (deactivating || busy || !focusAfter.current) return;
    const target = focusAfter.current;
    focusAfter.current = null;
    (document.getElementById(switchId(target)) ?? document.getElementById(rowId(target)))?.focus();
  }, [deactivating, busy, modules, stale]);

  function applySaved(result: Extract<ModuleActionResult, { success: true }>, module: ModuleView, enabled: boolean) {
    setError(null);
    if (result.data.modules) {
      setModules(result.data.modules);
      setStale(false);
    } else {
      setStale(true);
    }
    focusAfter.current = module.module;
    toast.success(enabled ? p.activated(module.name) : p.deactivated(module.name));
  }

  async function activate(module: ModuleView) {
    if (busy) return;
    setBusy(module.module);
    setError(null);
    // Whatever the answer, the focus goes back to the module's switch (or its row).
    focusAfter.current = module.module;
    let result: ModuleActionResult;
    try {
      result = await setModuleAction({ module: module.module, enabled: true });
    } catch {
      // The action did not answer (network, a new deployment): whether it saved is unknown.
      setStale(true);
      setError(e.saveError);
      return;
    } finally {
      setBusy(null);
    }
    if (!result.success) {
      setError(result.error);
      return;
    }
    applySaved(result, module, true);
  }

  if (loadError) return <LoadError message={loadError} />;

  return (
    <div className="space-y-section">
      {!canEdit && <p data-glass-card className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg-muted">{p.viewOnly}</p>}
      {stale && (
        <p role="alert" className="rounded-lg border border-warning-line bg-warning-subtle px-4 py-2 text-sm text-warning-fg">
          {e.viewStale}
        </p>
      )}
      {error && (
        <p role="alert" className="rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
          {error}
        </p>
      )}

      <ul aria-label={p.listLabel} data-glass-card className="divide-y divide-line rounded-xl border border-line bg-surface">
        {modules.map((module) => (
          <li key={module.module} id={rowId(module.module)} tabIndex={-1} className="flex flex-wrap items-center justify-between gap-3 px-4 py-4 md:px-card md:py-row">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold text-fg">{module.name}</h2>
                <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${BADGE_TONES[TONES[module.state]].className}`}>
                  {p.states[module.state]}
                </span>
              </div>
              <ModuleNote module={module} modules={modules} />
            </div>
            {canEdit && !stale && <ModuleSwitch module={module} busy={busy} onActivate={activate} onDeactivate={setDeactivating} />}
          </li>
        ))}
      </ul>

      <DeactivateModuleDialog
        module={deactivating}
        screens={deactivating ? screens[deactivating.module] : []}
        onClose={() => {
          if (deactivating) focusAfter.current = deactivating.module;
          setDeactivating(null);
        }}
        onDeactivated={(result, module) => {
          setDeactivating(null);
          applySaved(result, module, false);
        }}
        onUnknown={() => {
          setDeactivating(null);
          setStale(true);
          setError(e.saveError);
        }}
      />
    </div>
  );
}

/** Why a module is as it is, or what must change first: the same text as the guard's code. */
function ModuleNote({ module, modules }: { module: ModuleView; modules: ModuleView[] }) {
  let text: string | null = null;
  if (module.base) text = p.base;
  else if (!module.licensed) text = p.contactProvider;
  else if (module.blockedBy.length > 0) text = e["module.requires_inactive"](names(modules, module.blockedBy));
  else if (module.enabled && module.neededBy.length > 0) text = e["module.required_by_active"](names(modules, module.neededBy));
  return text ? <p className="text-sm text-fg-muted">{text}</p> : null;
}

/** «Activar» or «Desactivar», only where the guard would allow it. */
function ModuleSwitch({
  module,
  busy,
  onActivate,
  onDeactivate,
}: {
  module: ModuleView;
  busy: TenantModule | null;
  onActivate: (module: ModuleView) => void;
  onDeactivate: (module: ModuleView) => void;
}) {
  if (module.base || !module.licensed) return null;
  if (module.enabled) {
    if (module.neededBy.length > 0) return null;
    return (
      <Button id={switchId(module.module)} variant="secondary" disabled={busy !== null} onClick={() => onDeactivate(module)}>
        {p.deactivate(module.name)}
      </Button>
    );
  }
  if (module.blockedBy.length > 0) return null;
  return (
    <Button
      id={switchId(module.module)}
      variant="secondary"
      loading={busy === module.module}
      disabled={busy !== null && busy !== module.module}
      onClick={() => onActivate(module)}
    >
      {p.activate(module.name)}
    </Button>
  );
}

function DeactivateModuleDialog({
  module,
  screens,
  onClose,
  onDeactivated,
  onUnknown,
}: {
  module: ModuleView | null;
  screens: string[];
  onClose: () => void;
  onDeactivated: (result: Extract<ModuleActionResult, { success: true }>, module: ModuleView) => void;
  /** The action did not answer: whether it saved is unknown. */
  onUnknown: () => void;
}) {
  const d = p.deactivateDialog;
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => setError(null), [module]);
  // A refused switch: the focus goes back to «Desactivar módulo», enabled again, next to the alert.
  useEffect(() => {
    if (error) document.getElementById(CONFIRM_ID)?.focus();
  }, [error]);

  async function confirm() {
    if (!module || saving) return;
    setSaving(true);
    setError(null);
    let result: ModuleActionResult;
    try {
      result = await setModuleAction({ module: module.module, enabled: false });
    } catch {
      onUnknown();
      return;
    } finally {
      setSaving(false);
    }
    if (!result.success) {
      setError(result.error);
      return;
    }
    onDeactivated(result, module);
  }

  return (
    <Dialog open={module !== null} onClose={onClose} title={module ? d.title(module.name) : d.submit} busy={saving}>
      <div className="space-y-5">
        <div className="space-y-2 text-sm text-fg-muted">
          <p>{d.hides}</p>
          <ul className="list-disc space-y-1 pl-5">
            {screens.map((screen) => (
              <li key={screen}>{screen}</li>
            ))}
            <li>{d.hidesGeneric}</li>
          </ul>
          <p>{d.keeps}</p>
        </div>
        {error && (
          <p role="alert" className="rounded-lg border border-danger-line bg-danger-subtle px-4 py-2 text-sm text-danger-fg">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-3 pt-1">
          <Button id={CONFIRM_ID} variant="danger" className="flex-1" loading={saving} onClick={confirm}>
            {d.submit}
          </Button>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {messages.common.cancel}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
