import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  findDocumentBySha,
  getOriginalsDir,
  getWorkingDir,
  insertDocumentWithPages,
} from "@/lib/domain/db";
import type {
  DocumentKind,
  DocumentPage,
  IngestionStatus,
  UploadedDocument,
} from "@/lib/domain/types";

export interface RawUploadFile {
  filename: string;
  relativePath?: string;
  mimeType: string;
  buffer: Buffer;
}

export interface IngestResult {
  document: UploadedDocument;
  pages: DocumentPage[];
}

export function formatPageRanges(pages: number[]): string {
  if (!pages || pages.length === 0) return "";
  const sorted = Array.from(new Set(pages.filter((n) => n >= 1))).sort((a, b) => a - b);
  if (sorted.length === 0) return "";

  const ranges: string[] = [];
  let start = sorted[0];
  let end = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === end + 1) {
      end = sorted[i];
    } else {
      ranges.push(start === end ? `${start}` : `${start}-${end}`);
      start = sorted[i];
      end = sorted[i];
    }
  }
  ranges.push(start === end ? `${start}` : `${start}-${end}`);
  const prefix = sorted.length === 1 ? "p." : "pp.";
  return `${prefix} ${ranges.join(", ")}`;
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "document";
}

function initialDocKindFromMime(mimeType: string, filename: string): DocumentKind {
  if (/\.(png|jpe?g|webp|gif)$/i.test(filename) || mimeType.startsWith("image/")) {
    return "evidence_image";
  }
  if (/\.eml$/i.test(filename) || mimeType === "message/rfc822") {
    return "correspondence";
  }
  if (/\.csv$/i.test(filename)) {
    return "invoice_ledger";
  }
  return "other";
}

/**
 * Software-only intake step:
 * Accepts the upload, hashes bytes (SHA-256), archives the untouched original in `originals/`,
 * creates an isolated working copy in `working/`, and queues it for AI scanning and parsing.
 */
export async function ingestUploadedFile(
  matterId: string,
  file: RawUploadFile,
  persist: boolean = true
): Promise<IngestResult> {
  const docId = crypto.randomUUID();
  const uploadedAt = new Date().toISOString();
  const sha256 = crypto.createHash("sha256").update(file.buffer).digest("hex");
  const storedName = `${sha256.slice(0, 12)}_${sanitizeFilename(file.filename)}`;

  let originalPath = "";
  let storagePath = "";
  if (persist) {
    originalPath = path.join(getOriginalsDir(matterId), storedName);
    if (!fs.existsSync(originalPath)) {
      fs.writeFileSync(originalPath, file.buffer);
    }

    storagePath = path.join(getWorkingDir(matterId), storedName);
    fs.writeFileSync(storagePath, file.buffer);
  }

  if (persist) {
    const existing = findDocumentBySha(matterId, sha256);
    if (existing) {
      const dupDoc: UploadedDocument = {
        id: docId,
        matterId,
        filename: file.filename,
        relativePath: file.relativePath,
        mimeType: file.mimeType || "application/octet-stream",
        sizeBytes: file.buffer.length,
        sha256,
        docKind: existing.docKind,
        ingestionStatus: "duplicate",
        statusNote: `Exact duplicate of "${existing.filename}".`,
        duplicateOfDocId: existing.id,
        pageCount: 0,
        originalPath: existing.originalPath || originalPath,
        storagePath: existing.storagePath || storagePath,
        uploadedAt,
      };
      insertDocumentWithPages(dupDoc, []);
      return { document: dupDoc, pages: [] };
    }
  }

  const workingSize = file.buffer.length;
  const ingestionStatus: IngestionStatus =
    workingSize === 0 ? "corrupt_unreadable" : "pending_ai_scan";
  const statusNote =
    workingSize === 0
      ? "This file is empty and cannot be scanned."
      : "Pending";

  const document: UploadedDocument = {
    id: docId,
    matterId,
    filename: file.filename,
    relativePath: file.relativePath,
    mimeType: file.mimeType || "application/octet-stream",
    sizeBytes: workingSize,
    sha256,
    docKind: initialDocKindFromMime(file.mimeType || "", file.filename),
    ingestionStatus,
    statusNote,
    pageCount: 0,
    originalPath: originalPath || undefined,
    storagePath,
    uploadedAt,
  };

  if (persist) {
    insertDocumentWithPages(document, []);
  }

  return { document, pages: [] };
}
