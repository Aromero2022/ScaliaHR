"use client";

import { clsx } from "clsx";
import { useId, type ComponentProps, type ReactNode } from "react";

// D43: a form control with its label always visible (never a placeholder
// alone), and the hint and error tied to it with aria-describedby. Spacing
// from D19: label to control 8 px, control to help 4 px; forms put 20 px
// between fields (space-y-5).

type FieldText = { label: string; hint?: ReactNode; error?: string | null };

const CONTROL =
  "w-full rounded-lg border border-control bg-surface-raised px-3 py-2.5 text-sm text-fg placeholder:text-fg-subtle focus:border-focus focus:ring-1 focus:ring-focus focus:outline-none aria-invalid:border-danger";

/** D73: a read-only value; its own background (no tailwind-merge here, so CONTROL's is not overridden). */
const READ_ONLY =
  "w-full cursor-default rounded-lg border border-control bg-surface-muted px-3 py-2.5 text-sm text-fg focus:border-focus focus:ring-1 focus:ring-focus focus:outline-none aria-invalid:border-danger";

function useField({ hint, error }: Pick<FieldText, "hint" | "error">) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(" ") || undefined;
  return { id, hintId, errorId, control: { id, "aria-describedby": describedBy, "aria-invalid": error ? true : undefined } };
}

function Shell({ id, hintId, errorId, label, hint, error, required, children }: FieldText & { id: string; hintId: string; errorId: string; required?: boolean; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className="mb-2 block text-sm font-medium text-fg-muted">
        {label}
        {required && <span aria-hidden="true" className="text-danger-fg"> *</span>}
      </label>
      {children}
      {hint && (
        <p id={hintId} className="mt-1 text-xs text-fg-subtle">
          {hint}
        </p>
      )}
      {error && (
        <p id={errorId} className="mt-1 text-xs text-danger-fg">
          {error}
        </p>
      )}
    </div>
  );
}

export function InputField({ label, hint, error, className, ...input }: FieldText & ComponentProps<"input">) {
  const f = useField({ hint, error });
  return (
    <Shell id={f.id} hintId={f.hintId} errorId={f.errorId} label={label} hint={hint} error={error} required={input.required}>
      <input {...input} {...f.control} className={clsx(CONTROL, className)} />
    </Shell>
  );
}

export function SelectField({ label, hint, error, className, children, ...select }: FieldText & ComponentProps<"select">) {
  const f = useField({ hint, error });
  return (
    <Shell id={f.id} hintId={f.hintId} errorId={f.errorId} label={label} hint={hint} error={error} required={select.required}>
      <select {...select} {...f.control} className={clsx(CONTROL, className)}>
        {children}
      </select>
    </Shell>
  );
}

export function TextareaField({ label, hint, error, className, ...textarea }: FieldText & ComponentProps<"textarea">) {
  const f = useField({ hint, error });
  return (
    <Shell id={f.id} hintId={f.hintId} errorId={f.errorId} label={label} hint={hint} error={error} required={textarea.required}>
      <textarea {...textarea} {...f.control} className={clsx(CONTROL, className)} />
    </Shell>
  );
}

/**
 * D73: a field the person sees but may not edit. Its value in force (a list's option name, not its code) in
 * an input that is read only and has no name, so the form never sends it; `empty` stands in for no value,
 * and the hint says why it is read only and is the input's description. It stays in the tab order, so the
 * keyboard and screen readers reach it. An error (a field the configuration requires, empty in force) is
 * shown and described like any field's, so the person learns why the form stops.
 */
export function ReadOnlyField({
  label,
  value,
  empty,
  hint,
  error,
  type = "text",
}: {
  label: string;
  value: string | null | undefined;
  empty: string;
  hint: string;
  error?: string | null;
  type?: "text" | "date";
}) {
  const f = useField({ hint, error });
  const blank = value === null || value === undefined || value === "";
  return (
    <Shell id={f.id} hintId={f.hintId} errorId={f.errorId} label={label} hint={hint} error={error}>
      <input {...f.control} type={blank ? "text" : type} value={blank ? empty : value} readOnly className={READ_ONLY} />
    </Shell>
  );
}
