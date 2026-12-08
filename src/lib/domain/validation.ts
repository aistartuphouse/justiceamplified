/** Runtime checks for values that arrive in API request bodies. */
import type {
  ConflictStatus,
  DeadlineKind,
  MatterStage,
  VerificationStatus,
} from "./types";

const DEADLINE_KINDS: readonly DeadlineKind[] = [
  "hard_deadline",
  "cure_window",
  "response_due",
  "hearing",
  "filing",
  "payment_due",
  "custom",
];

const DEADLINE_PRIORITIES = ["critical", "high", "normal"] as const;

export function isDeadlineKind(v: unknown): v is DeadlineKind {
  return typeof v === "string" && (DEADLINE_KINDS as readonly string[]).includes(v);
}

export function isDeadlinePriority(
  v: unknown
): v is "critical" | "high" | "normal" {
  return (
    typeof v === "string" &&
    (DEADLINE_PRIORITIES as readonly string[]).includes(v)
  );
}

export function isIsoDateString(v: unknown): v is string {
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
}

const MATTER_STAGES: readonly MatterStage[] = [
  "triage",
  "escalated_urgent",
  "conflict_review",
  "uploaded_processing",
  "attorney_review",
  "client_clarification",
  "accepted",
  "declined",
];

const CONFLICT_STATUSES: readonly ConflictStatus[] = [
  "clear",
  "potential_conflict",
  "conflict_confirmed",
];

const VERIFICATION_STATUSES: readonly VerificationStatus[] = [
  "verified_quote",
  "client_claim_unverified",
  "unverified_inference",
  "uncertain_scan_quote",
  "attorney_approved",
  "attorney_rejected",
  "needs_client_clarification",
];

export function isMatterStage(v: unknown): v is MatterStage {
  return typeof v === "string" && (MATTER_STAGES as readonly string[]).includes(v);
}

export function isConflictStatus(v: unknown): v is ConflictStatus {
  return typeof v === "string" && (CONFLICT_STATUSES as readonly string[]).includes(v);
}

export function isVerificationStatus(v: unknown): v is VerificationStatus {
  return (
    typeof v === "string" && (VERIFICATION_STATUSES as readonly string[]).includes(v)
  );
}

/**
 * Audit action labels are machine codes like `MATTER_ACCEPTED`. Anything else
 * falls back to the default so free text can't be passed off as a system event.
 */
export function auditActionLabel(v: unknown, fallback: string): string {
  return typeof v === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(v) ? v : fallback;
}
