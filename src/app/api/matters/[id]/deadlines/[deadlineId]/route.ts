import { NextResponse } from "next/server";
import { requireMatterAccess } from "@/lib/auth/api-guard";
import {
  addAuditEvent,
  deleteDeadline,
  getMatterWorkspaceForUser,
  updateDeadline,
} from "@/lib/domain/db";
import type { MatterDeadline } from "@/lib/domain/types";
import {
  isDeadlineKind,
  isDeadlinePriority,
  isIsoDateString,
} from "@/lib/domain/validation";

export async function PATCH(
  req: Request,
  context: { params: Promise<{ id: string; deadlineId: string }> }
) {
  const { id, deadlineId } = await context.params;
  const guard = await requireMatterAccess(id);
  if (guard.error) return guard.error;

  const body = await req.json().catch(() => ({}));
  const patch: Partial<
    Pick<MatterDeadline, "title" | "dueDate" | "kind" | "priority" | "description" | "completed">
  > = {};

  if (body.title !== undefined) {
    const t = String(body.title).trim().slice(0, 200);
    if (!t) {
      return NextResponse.json({ error: "Title cannot be empty." }, { status: 400 });
    }
    patch.title = t;
  }
  if (body.dueDate !== undefined) {
    const d = String(body.dueDate).trim();
    if (!isIsoDateString(d)) {
      return NextResponse.json({ error: "Invalid dueDate (YYYY-MM-DD)." }, { status: 400 });
    }
    patch.dueDate = d;
  }
  if (body.kind !== undefined && isDeadlineKind(body.kind)) {
    patch.kind = body.kind;
  }
  if (body.priority !== undefined && isDeadlinePriority(body.priority)) {
    patch.priority = body.priority;
  }
  if (body.description !== undefined) {
    patch.description = String(body.description).trim().slice(0, 1000) || undefined;
  }
  if (body.completed !== undefined) {
    patch.completed = Boolean(body.completed);
  }

  const updated = updateDeadline(id, deadlineId, patch);
  if (!updated) {
    return NextResponse.json({ error: "Deadline not found." }, { status: 404 });
  }

  addAuditEvent(
    id,
    guard.user.role === "client" ? "client" : "attorney",
    "DEADLINE_UPDATED",
    `${guard.user.fullName} updated deadline "${updated.title}" (${updated.dueDate}${
      updated.completed ? " · completed" : ""
    }).`
  );

  return NextResponse.json({
    deadline: updated,
    workspace: getMatterWorkspaceForUser(id, guard.user),
  });
}

export async function DELETE(
  _req: Request,
  context: { params: Promise<{ id: string; deadlineId: string }> }
) {
  const { id, deadlineId } = await context.params;
  const guard = await requireMatterAccess(id);
  if (guard.error) return guard.error;

  const deleted = deleteDeadline(id, deadlineId);
  if (!deleted) {
    return NextResponse.json({ error: "Deadline not found." }, { status: 404 });
  }

  addAuditEvent(
    id,
    guard.user.role === "client" ? "client" : "attorney",
    "DEADLINE_REMOVED",
    `${guard.user.fullName} removed a deadline from the matter calendar.`
  );

  return NextResponse.json({
    workspace: getMatterWorkspaceForUser(id, guard.user),
  });
}
