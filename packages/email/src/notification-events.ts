// D59: the notices the workflow engine writes to the outbox, shared by the
// worker (delivery) and the web (preferences and unsubscribing). No React
// here. The list is the CHECK notification_outbox_event_type_known and
// notification_preferences_event_known; a test keeps them equal.

export const NOTIFICATION_EVENTS = [
  "workflow.assigned",
  "workflow.contributor",
  "workflow.cc",
  "workflow.approved",
  "workflow.rejected",
  "workflow.sent_back",
  "workflow.cancelled",
  "workflow.commented",
] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

export const NOTIFICATION_CHANNELS = ["email", "push"] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

/**
 * What the person has to approve: it can never be turned off, by the person
 * or the company, on any channel (CHECK notification_preferences_critical_on),
 * and its email carries no unsubscribe link.
 */
export const CRITICAL_NOTIFICATION_EVENTS = ["workflow.assigned"] as const satisfies readonly NotificationEvent[];
export type CriticalNotificationEvent = (typeof CRITICAL_NOTIFICATION_EVENTS)[number];
/** The notices a person or the company may turn off. */
export type EditableNotificationEvent = Exclude<NotificationEvent, CriticalNotificationEvent>;

export function isNotificationEvent(value: string): value is NotificationEvent {
  return (NOTIFICATION_EVENTS as readonly string[]).includes(value);
}

export function isCriticalNotification(event: NotificationEvent): event is CriticalNotificationEvent {
  return (CRITICAL_NOTIFICATION_EVENTS as readonly string[]).includes(event);
}

export const EDITABLE_NOTIFICATION_EVENTS: readonly EditableNotificationEvent[] = NOTIFICATION_EVENTS.filter(
  (event): event is EditableNotificationEvent => !isCriticalNotification(event),
);
