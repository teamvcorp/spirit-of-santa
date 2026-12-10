/**
 * Parent email notification kinds (Phase 7): client-safe, so the settings FORM and the server
 * share ONE list (a kind missing from the form would be switched off on every save).
 */
/** "requests" (deed helpers H2, 2026-12-09): a good-deed offer or request is waiting for the parent's Yes/No. */
export const NOTIFY_KINDS = ["magic", "deeds", "reminders", "requests"] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];
export type NotifyPrefs = Record<NotifyKind, boolean>;
