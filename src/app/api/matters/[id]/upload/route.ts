import path from "node:path";
import { after, NextResponse } from "next/server";
import { requireMatterAccess } from "@/lib/auth/api-guard";
import { getMatterWorkspaceForUser } from "@/lib/domain/db";
import type { RawUploadFile } from "@/lib/pipeline/ingest";
import {
  ingestMatterUploads,
  startBackgroundAnalysis,
} from "@/lib/pipeline/run-pipeline";

const IGNORED_OS_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

const MB = 1024 * 1024;

function readLimit(name: string, fallback: number): number {
  const n = Number.parseInt(process.env[name]?.trim() || "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Every file is held in memory while it is archived, so cap what one request can send. */
function uploadLimits() {
  return {
    maxFiles: readLimit("UPLOAD_MAX_FILES", 500),
    maxFileBytes: readLimit("UPLOAD_MAX_FILE_MB", 50) * MB,
    maxTotalBytes: readLimit("UPLOAD_MAX_TOTAL_MB", 300) * MB,
  };
}

function tooLarge(message: string) {
  return NextResponse.json({ error: message }, { status: 413 });
}

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const guard = await requireMatterAccess(id);
  if (guard.error) return guard.error;

  const limits = uploadLimits();
  // Reject oversized requests before reading the body into memory.
  const declaredLength = Number(req.headers.get("content-length") || 0);
  if (declaredLength > limits.maxTotalBytes + MB) {
    return tooLarge(
      `This upload is too large. Send at most ${limits.maxTotalBytes / MB} MB at a time.`
    );
  }

  const formData = await req.formData();
  const entries = formData.getAll("files");
  if (entries.length > limits.maxFiles) {
    return tooLarge(`Upload at most ${limits.maxFiles} files at a time.`);
  }
  let totalBytes = 0;
  for (const entry of entries) {
    if (!(entry instanceof File)) continue;
    if (entry.size > limits.maxFileBytes) {
      return tooLarge(
        `"${entry.name}" is larger than the ${limits.maxFileBytes / MB} MB per-file limit.`
      );
    }
    totalBytes += entry.size;
  }
  if (totalBytes > limits.maxTotalBytes) {
    return tooLarge(
      `This upload is too large. Send at most ${limits.maxTotalBytes / MB} MB at a time.`
    );
  }

  const relativePaths = formData.getAll("paths").map((p) => String(p || ""));
  const files: RawUploadFile[] = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry instanceof File) {
      const rawRelPath = relativePaths[i] || entry.name || "uploaded_file";
      const baseName = path.posix.basename(rawRelPath.replace(/\\/g, "/"));
      if (IGNORED_OS_FILES.has(baseName.toLowerCase())) continue;

      const arrayBuf = await entry.arrayBuffer();
      files.push({
        filename: baseName || "uploaded_file",
        relativePath: rawRelPath.replace(/\\/g, "/"),
        mimeType: entry.type || "application/octet-stream",
        buffer: Buffer.from(arrayBuf),
      });
    }
  }

  if (files.length === 0) {
    return NextResponse.json(
      { error: "No valid files attached in upload request." },
      { status: 400 }
    );
  }

  const startedAt = Date.now();
  if (!(await ingestMatterUploads(id, files))) {
    return NextResponse.json({ error: "Matter not found" }, { status: 404 });
  }

  // Respond as soon as originals are archived; the AI scan and analysis run
  // in the background and the case page polls for progress.
  const job = startBackgroundAnalysis(id, { startedAt });
  after(() => job);

  return NextResponse.json({ workspace: getMatterWorkspaceForUser(id, guard.user) }, { status: 202 });
}
