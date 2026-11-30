"use client";

import { useId, useState, useTransition } from "react";
import {
  isCriticalNotification,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_EVENTS,
  type NotificationChannel,
  type NotificationEvent,
} from "@scaliahr/email/notification-events";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { messages } from "@/lib/i18n/es-MX";

// D59 (PR 4): one form for the person's notices (/profile/notifications) and
// the company's defaults (/admin-center/notifications). Each notice is a
// group named by its legend, with one select per channel; the critical one
// has no control, it is always on. One primary button saves every choice.

const t = messages.notifications;

type ByChannel<T> = Record<NotificationChannel, T>;
type Choice = "company" | "on" | "off";
type Item = { eventType: NotificationEvent; channel: NotificationChannel; choice: Choice };

type Props =
  | {
      target: "person";
      company: Record<NotificationEvent, ByChannel<boolean>>;
      initial: Record<NotificationEvent, ByChannel<Choice>>;
      save: (items: Item[]) => Promise<{ error?: string }>;
    }
  | {
      target: "company";
      company: Record<NotificationEvent, ByChannel<boolean>>;
      save: (items: Item[]) => Promise<{ error?: string }>;
    };

const EDITABLE = NOTIFICATION_EVENTS.filter((event) => !isCriticalNotification(event));
const CRITICAL = NOTIFICATION_EVENTS.filter(isCriticalNotification);

function startingChoices(props: Props): Record<NotificationEvent, ByChannel<Choice>> {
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
  ) as Record<NotificationEvent, ByChannel<Choice>>;
}

export function PreferencesForm(props: Props) {
  const [choices, setChoices] = useState(() => startingChoices(props));
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const toast = useToast();
  const id = useId();

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const items: Item[] = EDITABLE.flatMap((eventType) =>
      NOTIFICATION_CHANNELS.map((channel) => ({ eventType, channel, choice: choices[eventType][channel] })),
    );
    startTransition(async () => {
      try {
        const result = await props.save(items);
        if (result.error) setError(result.error);
        else toast.success(props.target === "person" ? t.saved : t.savedCompany);
      } catch {
        setError(t.saveError);
      }
    });
  }

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      {CRITICAL.map((event) => (
        <div key={event} className="rounded-xl border border-line bg-surface p-4 sm:p-6">
          <h2 className="text-base font-semibold text-fg">{t.events[event].name}</h2>
          <p className="mt-1 text-sm text-fg-muted">{t.events[event].description}</p>
          <p className="mt-3 text-sm font-medium text-fg">
            {t.alwaysOn}
            <span className="font-normal text-fg-muted">. {t.alwaysOnNote}</span>
          </p>
        </div>
      ))}
      {EDITABLE.map((event) => (
        <div key={event} className="rounded-xl border border-line bg-surface p-4 sm:p-6">
          <fieldset aria-describedby={`${id}-${event}`}>
            <legend className="text-base font-semibold text-fg">{t.events[event].name}</legend>
            <p id={`${id}-${event}`} className="mt-1 text-sm text-fg-muted">
              {t.events[event].description}
            </p>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              {NOTIFICATION_CHANNELS.map((channel) => (
                <SelectField
                  key={channel}
                  label={t.channels[channel]}
                  value={choices[event][channel]}
                  disabled={pending}
                  onChange={(e) => {
                    const value = e.target.value as Choice;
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
      <p className="text-sm text-fg-subtle">{t.pushNote}</p>
      {error && (
        <p role="alert" className="text-sm text-danger-fg">
          {error}
        </p>
      )}
      <Button type="submit" loading={pending}>
        {t.save}
      </Button>
    </form>
  );
}
