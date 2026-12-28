"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  EDITABLE_NOTIFICATION_EVENTS,
  isCriticalNotification,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_EVENTS,
  type EditableNotificationEvent,
  type NotificationChannel,
  type NotificationEvent,
} from "@scaliahr/email/notification-events";
import type { PersonChoice } from "@/lib/notifications/preferences";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { messages } from "@/lib/i18n/es-MX";

// D59 (PR 4): one form for the person's notices (/profile/notifications) and
// the company's defaults (/admin-center/notifications). Each notice is a
// group named by its legend, which holds the notice's heading, with one
// select per channel; the critical one has no control, it is always on. One
// primary button saves every choice and gets the focus back when it is done.

const t = messages.notifications;

type ByChannel<T> = Record<NotificationChannel, T>;
type Item<C> = { eventType: EditableNotificationEvent; channel: NotificationChannel; choice: C };

type Props =
  | {
      target: "person";
      company: Record<NotificationEvent, ByChannel<boolean>>;
      initial: Record<NotificationEvent, ByChannel<PersonChoice>>;
      save: (items: Item<PersonChoice>[]) => Promise<{ error?: string }>;
    }
  | {
      target: "company";
      company: Record<NotificationEvent, ByChannel<boolean>>;
      save: (items: Item<"on" | "off">[]) => Promise<{ error?: string }>;
    };

const CRITICAL = NOTIFICATION_EVENTS.filter(isCriticalNotification);

/** A select's value as a choice; anything else (never in practice) keeps the company's. */
function asChoice(value: string): PersonChoice {
  return value === "on" || value === "off" ? value : "company";
}

function startingChoices(props: Props): Record<NotificationEvent, ByChannel<PersonChoice>> {
  return Object.fromEntries(
    NOTIFICATION_EVENTS.map((event) => [
      event,
      Object.fromEntries(
        NOTIFICATION_CHANNELS.map((channel) => [
          channel,
          props.target === "person" ? props.initial[event][channel] : props.company[event][channel] ? "on" : "off",
        ]),
      ),
    ]),
  ) as Record<NotificationEvent, ByChannel<PersonChoice>>;
}

export function PreferencesForm(props: Props) {
  const [choices, setChoices] = useState(() => startingChoices(props));
  const [error, setError] = useState<string | null>(null);
  // Saving lasts until the action answers. The action renders the page
  // again no more (D59, PR 7): what the form shows is what was saved.
  const [saving, setSaving] = useState(false);
  const toast = useToast();
  const id = useId();
  const saveButton = useRef<HTMLButtonElement>(null);
  const wasSaving = useRef(false);

  // The button is disabled while saving, which takes the focus away from it: give it back when done.
  useEffect(() => {
    if (wasSaving.current && !saving) saveButton.current?.focus();
    wasSaving.current = saving;
  }, [saving]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setError(null);
    setSaving(true);
    const items = EDITABLE_NOTIFICATION_EVENTS.flatMap((eventType) =>
      NOTIFICATION_CHANNELS.map((channel) => ({ eventType, channel, choice: choices[eventType][channel] })),
    );
    try {
      const result =
        props.target === "person"
          ? await props.save(items)
          : await props.save(items.map((item) => ({ ...item, choice: item.choice === "off" ? "off" : "on" })));
      if (result.error) setError(result.error);
      else toast.success(props.target === "person" ? t.saved : t.savedCompany);
    } catch {
      setError(t.saveError);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      {CRITICAL.map((event) => (
        <div key={event} data-glass-card className="rounded-xl border border-line bg-surface p-4 sm:p-card">
          <h2 className="text-base font-semibold text-fg">{t.events[event].name}</h2>
          <p className="mt-1 text-sm text-fg-muted">{t.events[event].description}</p>
          <p className="mt-3 text-sm font-medium text-fg">
            {t.alwaysOn}
            <span className="font-normal text-fg-muted">. {props.target === "person" ? t.alwaysOnNote : t.alwaysOnNoteCompany}</span>
          </p>
        </div>
      ))}
      {EDITABLE_NOTIFICATION_EVENTS.map((event) => (
        <div key={event} data-glass-card className="rounded-xl border border-line bg-surface p-4 sm:p-card">
          <fieldset aria-describedby={`${id}-${event}`}>
            <legend>
              <h2 className="text-base font-semibold text-fg">{t.events[event].name}</h2>
            </legend>
            <p id={`${id}-${event}`} className="mt-1 text-sm text-fg-muted">
              {t.events[event].description}
            </p>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              {NOTIFICATION_CHANNELS.map((channel) => (
                <SelectField
                  key={channel}
                  label={t.channels[channel]}
                  value={choices[event][channel]}
                  // 9c: 44 px touch targets.
                  className="min-h-11"
                  onChange={(e) => {
                    const value = asChoice(e.target.value);
                    setChoices((all) => ({ ...all, [event]: { ...all[event], [channel]: value } }));
                  }}
                >
                  {props.target === "person" && <option value="company">{t.options.company(props.company[event][channel])}</option>}
                  <option value="on">{t.options.on}</option>
                  <option value="off">{t.options.off}</option>
                </SelectField>
              ))}
            </div>
          </fieldset>
        </div>
      ))}
      <div data-glass-strip className="space-y-4">
        <p className="text-sm text-fg-subtle">{t.pushNote}</p>
        {error && (
          <p role="alert" className="text-sm text-danger-fg">
            {error}
          </p>
        )}
        <Button ref={saveButton} type="submit" loading={saving}>
          {t.save}
        </Button>
      </div>
    </form>
  );
}
