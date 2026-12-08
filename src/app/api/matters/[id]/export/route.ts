import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { logAdminCrossAccess, requireMatterAccess } from "@/lib/auth/api-guard";
import {
  addAuditEvent,
  getDataDir,
  getMatterWorkspaceForUser,
} from "@/lib/domain/db";
import type { UploadedDocument } from "@/lib/domain/types";
import { publicErrorMessage } from "@/lib/errors";
import {
  buildPacketPdf,
  PACKET_LABELS,
  packetFilename,
  type PacketKind,
} from "@/lib/export/court-packets";

function isPacketKind(v: string | null): v is PacketKind {
  return v === "intake" || v === "binder";
}

/** Reads an exhibit's archived original, refusing anything outside the data dir. */
function readOriginal(doc: UploadedDocument): Uint8Array | null {
  const dataDir = path.resolve(getDataDir());
  for (const candidate of [doc.originalPath, doc.storagePath]) {
    if (!candidate) continue;
    const resolved = path.resolve(candidate);
    if (!resolved.startsWith(dataDir + path.sep)) continue;
    try {
      return fs.readFileSync(resolved);
    } catch {
      // Try the next copy.
    }
  }
  return null;
}

/**
 * GET /api/matters/:id/export?type=intake|binder
 * Builds the intake packet or the courtroom / small-claims binder as a PDF.
 */
export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const guard = await requireMatterAccess(id);
  if (guard.error) return guard.error;

  const url = new URL(req.url);
  const kind = url.searchParams.get("type");
  const inline = url.searchParams.get("inline") === "1";
  if (!isPacketKind(kind)) {
    return NextResponse.json(
      { error: 'Unknown export type. Use "intake" or "binder".' },
      { status: 400 }
    );
  }

  // Clients get the same redacted view they see in the app (no attorney strategy).
  const workspace = getMatterWorkspaceForUser(id, guard.user);
  if (!workspace) {
    return NextResponse.json({ error: "Matter not found" }, { status: 404 });
  }

  try {
    const bytes = await buildPacketPdf(workspace, {
      kind,
      preparedBy: { name: guard.user.fullName, role: guard.user.role },
      readOriginal,
    });

    addAuditEvent(
      id,
      guard.user.role === "client" ? "client" : "attorney",
      kind === "binder" ? "BINDER_EXPORTED" : "INTAKE_PACKET_EXPORTED",
      `${guard.user.fullName} exported the ${PACKET_LABELS[kind]}.`
    );
    logAdminCrossAccess({
      user: guard.user,
      matter: guard.matter,
      eventType: "ADMIN_PACKET_EXPORTED",
      detail: `Exported ${PACKET_LABELS[kind]} for matter "${guard.matter.title}".`,
    });

    const filename = packetFilename(kind, workspace.matter.title);
    return new NextResponse(Buffer.from(bytes), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${filename}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    return NextResponse.json(
      {
        error: publicErrorMessage(
          err,
          "The export could not be generated. Please try again.",
          "matters/export"
        ),
      },
      { status: 500 }
    );
  }
}
