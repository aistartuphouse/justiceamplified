import { after, NextResponse } from "next/server";
import { logAdminCrossAccess, requireMatterAccess, requireRole } from "@/lib/auth/api-guard";
import { getMatterAnalysisStatus } from "@/lib/domain/analysis-jobs";
import {
  addAuditEvent,
  addStageTiming,
  deleteMatter,
  getMatterWorkspaceForUser,
  logSecurityEvent,
  updateMatterFields,
} from "@/lib/domain/db";
import type { ConflictStatus, MatterStage } from "@/lib/domain/types";
import { startBackgroundAnalysis } from "@/lib/pipeline/run-pipeline";
import {
  auditActionLabel,
  isConflictStatus,
  isMatterStage,
} from "@/lib/domain/validation";

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const guard = await requireMatterAccess(id);
  if (guard.error) return guard.error;

  const workspace = getMatterWorkspaceForUser(id, guard.user);
  if (!workspace) {
    return NextResponse.json({ error: "Matter not found" }, { status: 404 });
  }
  logAdminCrossAccess({
    user: guard.user,
    matter: guard.matter,
    eventType: "ADMIN_MATTER_VIEWED",
    detail: `Viewed workspace for matter "${guard.matter.title}".`,
    dedupeWindowMs: 5 * 60 * 1000,
  });
  return NextResponse.json({ workspace });
}

export async function PATCH(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const guard = await requireMatterAccess(id);
  if (guard.error) return guard.error;

  const body = await req.json();

  if (body.reanalyze) {
    if (!getMatterWorkspaceForUser(id, guard.user)) {
      return NextResponse.json({ error: "Matter not found" }, { status: 404 });
    }
    // Ignore repeat clicks while a run is already in progress for this case.
    if (!getMatterAnalysisStatus(id)) {
      const onlyDocumentIds = body.documentId ? [String(body.documentId)] : undefined;
      const forceRescanWorkingCopies =
        body.retryFailedOnly || onlyDocumentIds ? false : true;
      const job = startBackgroundAnalysis(id, {
        forceRescanWorkingCopies,
        onlyDocumentIds,
      });
      after(() => job);
    }
    return NextResponse.json({ workspace: getMatterWorkspaceForUser(id, guard.user) }, { status: 202 });
  }

  // Stage transitions (accept/decline/conflict clearance) require attorney, staff, or admin authorization
  const roleError = requireRole(guard.user, ["attorney", "staff", "admin"]);
  if (roleError) return roleError;

  const patch: {
    stage?: MatterStage;
    conflictStatus?: ConflictStatus;
    conflictNotes?: string;
  } = {};

  if (body.stage !== undefined) {
    if (!isMatterStage(body.stage)) {
      return NextResponse.json({ error: "Invalid stage." }, { status: 400 });
    }
    patch.stage = body.stage;
  }
  if (body.conflictStatus !== undefined) {
    if (!isConflictStatus(body.conflictStatus)) {
      return NextResponse.json({ error: "Invalid conflict status." }, { status: 400 });
    }
    patch.conflictStatus = body.conflictStatus;
  }
  if (body.conflictNotes !== undefined) patch.conflictNotes = String(body.conflictNotes);

  const updatedMatter = updateMatterFields(id, patch);
  if (!updatedMatter) {
    return NextResponse.json({ error: "Matter not found" }, { status: 404 });
  }

  if (typeof body.reviewDurationMs === "number" && body.reviewDurationMs > 0) {
    addStageTiming(
      id,
      "attorney_review",
      body.reviewDurationMs,
      "attorney",
      body.decisionNote ? String(body.decisionNote) : undefined
    );
  }

  addAuditEvent(
    id,
    "attorney",
    auditActionLabel(body.actionLabel, "MATTER_STATUS_UPDATED"),
    body.decisionNote
      ? String(body.decisionNote)
      : `Updated stage to "${updatedMatter.stage}" (conflict: ${updatedMatter.conflictStatus}).`
  );
  logAdminCrossAccess({
    user: guard.user,
    matter: guard.matter,
    eventType: "ADMIN_MATTER_MODIFIED",
    detail: `Updated stage to "${updatedMatter.stage}" (conflict: ${updatedMatter.conflictStatus}).`,
  });

  const workspace = getMatterWorkspaceForUser(id, guard.user);
  return NextResponse.json({ workspace });
}

export async function DELETE(
  _req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const guard = await requireMatterAccess(id);
  if (guard.error) return guard.error;

  if (
    guard.user.role !== "admin" &&
    guard.matter.ownerUserId !== guard.user.id
  ) {
    return NextResponse.json(
      { error: "Only the matter owner or an administrator can remove this case." },
      { status: 403 }
    );
  }

  deleteMatter(id);
  logSecurityEvent({
    userId: guard.user.id,
    eventType:
      guard.user.role === "admin" && guard.matter.ownerUserId !== guard.user.id
        ? "ADMIN_MATTER_DELETED"
        : "MATTER_DELETED",
    targetMatterId: id,
    detail: `User ${guard.user.email} (${guard.user.role}) removed matter "${guard.matter.title}".`,
  });

  return NextResponse.json({ ok: true });
}
