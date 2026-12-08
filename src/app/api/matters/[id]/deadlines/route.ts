import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { requireMatterAccess } from "@/lib/auth/api-guard";
import {
  addAuditEvent,
  getMatterWorkspaceForUser,
  insertDeadline,
} from "@/lib/domain/db";
import type { MatterDeadline } from "@/lib/domain/types";
import {
  isDeadlineKind,
  isDeadlinePriority,
  isIsoDateString,
} from "@/lib/domain/validation";

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const guard = await requireMatterAccess(id);
  if (guard.error) return guard.error;

  const body = await req.json().catch(() => ({}));
  const title = String(body.title || "").trim().slice(0, 200);
  const dueDate = String(body.dueDate || "").trim();
  const kind = isDeadlineKind(body.kind) ? body.kind : "custom";
  const priority = isDeadlinePriority(body.priority) ? body.priority : "normal";
  const description = body.description
    ? String(body.description).trim().slice(0, 1000)
    : undefined;

  if (!title) {
    return NextResponse.json(
      { error: "Deadline title is required." },
      { status: 400 }
    );
  }
  if (!isIsoDateString(dueDate)) {
    return NextResponse.json(
      { error: "Valid dueDate (YYYY-MM-DD) is required." },
      { status: 400 }
    );
  }

  const deadline: MatterDeadline = {
    id: crypto.randomUUID(),
    matterId: id,
    title,
    dueDate,
    kind,
    priority,
    description,
    completed: false,
    source: "user",
    createdAt: new Date().toISOString(),
  };

  insertDeadline(deadline);
  addAuditEvent(
    id,
    guard.user.role === "client" ? "client" : "attorney",
    "DEADLINE_ADDED",
    `${guard.user.fullName} added deadline "${title}" for ${dueDate}.`
  );

  return NextResponse.json(
    {
      deadline,
      workspace: getMatterWorkspaceForUser(id, guard.user),
    },
    { status: 201 }
  );
}
