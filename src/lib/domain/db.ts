import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getMatterAnalysisStatus } from "./analysis-jobs";
import { scrubAuditEvent, scrubDocument, scrubRiskFlag } from "./legacy-text";
import type {
  AuditEvent,
  ClarificationQuestion,
  ClientNextStep,
  ClientRoleAssessment,
  ContradictionFlag,
  CoverageSummary,
  DeadlineKind,
  DisputeElementAssessment,
  DocumentPage,
  ExtractedFact,
  Matter,
  MatterChatMessage,
  MatterDeadline,
  MatterOwnerSummary,
  MatterQueueItem,
  MatterWorkspace,
  OpposingPartyAssessment,
  PilotStageTiming,
  SecurityAuditLog,
  SourceQuoteAnchor,
  TrustMetrics,
  UploadedDocument,
  UserAccount,
  UserRole,
  VerificationStatus,
} from "./types";

export function getDataDir(): string {
  return process.env.DATA_DIR
    ? path.resolve(process.env.DATA_DIR)
    : path.resolve(process.cwd(), "data");
}

export function getOriginalsDir(matterId: string): string {
  const dir = path.join(getDataDir(), "originals", matterId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getWorkingDir(matterId: string): string {
  const dir = path.join(getDataDir(), "working", matterId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getUploadsDir(matterId: string): string {
  return getWorkingDir(matterId);
}

const globalForDb = globalThis as unknown as {
  __jaDb?: DatabaseSync;
  __jaDbPath?: string;
  __jaSchemaVersion?: number;
};

/**
 * Bump when initSchema gains a table, column or index. The connection is cached
 * on globalThis and survives dev hot reloads, so without this a running server
 * would keep using the old schema until restarted.
 */
const SCHEMA_VERSION = 5;

function initSchema(db: DatabaseSync) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS matters (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      client_name TEXT NOT NULL,
      client_email TEXT NOT NULL,
      opposing_party TEXT NOT NULL,
      opposing_aliases_json TEXT NOT NULL DEFAULT '[]',
      jurisdiction TEXT NOT NULL,
      dispute_type TEXT NOT NULL,
      claimed_amount_cents INTEGER,
      hard_deadline_date TEXT,
      hard_deadline_reason TEXT,
      client_summary TEXT NOT NULL,
      stage TEXT NOT NULL,
      urgency TEXT NOT NULL,
      conflict_status TEXT NOT NULL,
      conflict_notes TEXT,
      engagement_acknowledged INTEGER NOT NULL DEFAULT 0,
      extraction_provider TEXT NOT NULL DEFAULT 'deterministic',
      governing_law TEXT,
      venue_or_arbitration TEXT,
      cure_period_days INTEGER,
      liability_cap_cents INTEGER,
      legal_plan_json TEXT,
      client_next_steps_json TEXT,
      owner_user_id TEXT,
      is_sample INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
      filename TEXT NOT NULL,
      relative_path TEXT,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      doc_kind TEXT NOT NULL,
      ingestion_status TEXT NOT NULL,
      status_note TEXT,
      duplicate_of_doc_id TEXT,
      page_count INTEGER NOT NULL DEFAULT 1,
      unreadable_pages_json TEXT,
      ocr_pages_json TEXT,
      original_path TEXT,
      storage_path TEXT NOT NULL,
      uploaded_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS document_pages (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      page_number INTEGER NOT NULL,
      text_content TEXT NOT NULL,
      readability_status TEXT,
      uncertain_segments_json TEXT,
      email_meta_json TEXT
    );

    CREATE TABLE IF NOT EXISTS facts (
      id TEXT PRIMARY KEY,
      matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
      category TEXT NOT NULL,
      element_key TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      event_date TEXT,
      amount_cents INTEGER,
      source_type TEXT NOT NULL,
      verification_status TEXT NOT NULL,
      anchor_json TEXT,
      attorney_note TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS dispute_elements (
      id TEXT PRIMARY KEY,
      matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
      element_key TEXT NOT NULL,
      label TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT NOT NULL,
      supporting_fact_ids_json TEXT NOT NULL DEFAULT '[]',
      missing_details_json TEXT NOT NULL DEFAULT '[]'
    );

    CREATE TABLE IF NOT EXISTS contradictions (
      id TEXT PRIMARY KEY,
      matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
      severity TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      related_fact_ids_json TEXT NOT NULL DEFAULT '[]',
      resolved INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS clarification_questions (
      id TEXT PRIMARY KEY,
      matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
      question TEXT NOT NULL,
      reason TEXT NOT NULL,
      related_fact_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      client_answer TEXT,
      answered_at TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_events (
      id TEXT PRIMARY KEY,
      matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      detail TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pilot_stage_timings (
      id TEXT PRIMARY KEY,
      matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
      stage TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      actor TEXT NOT NULL,
      notes TEXT,
      recorded_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL,
      organization TEXT,
      avatar_data_url TEXT,
      preferences_json TEXT,
      password_hash TEXT NOT NULL,
      password_algo TEXT NOT NULL DEFAULT 'scrypt-v1',
      is_active INTEGER NOT NULL DEFAULT 1,
      failed_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until TEXT,
      created_at TEXT NOT NULL,
      last_login_at TEXT
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT UNIQUE NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      user_agent TEXT
    );

    CREATE TABLE IF NOT EXISTS matter_access (
      matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      access_role TEXT NOT NULL,
      granted_at TEXT NOT NULL,
      PRIMARY KEY (matter_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS security_audit_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      event_type TEXT NOT NULL,
      target_matter_id TEXT,
      detail TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS auth_rate_limits (
      key TEXT PRIMARY KEY,
      count INTEGER NOT NULL,
      reset_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS matter_deadlines (
      id TEXT PRIMARY KEY,
      matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      due_date TEXT NOT NULL,
      kind TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'normal',
      description TEXT,
      completed INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'user',
      related_fact_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS matter_chat_messages (
      id TEXT PRIMARY KEY,
      matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      citations_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash);
    CREATE INDEX IF NOT EXISTS idx_deadlines_matter_date ON matter_deadlines(matter_id, due_date);
    CREATE INDEX IF NOT EXISTS idx_chat_matter_user ON matter_chat_messages(matter_id, user_id, created_at);
  `);

  // Safe idempotent column migrations for existing databases
  const matterCols = db
    .prepare("PRAGMA table_info(matters)")
    .all() as Array<{ name: string }>;
  if (!matterCols.some((c) => c.name === "owner_user_id")) {
    db.exec("ALTER TABLE matters ADD COLUMN owner_user_id TEXT");
  }
  // Must run after the owner_user_id migration: older databases lack the column.
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_matters_owner_user_id ON matters(owner_user_id)"
  );
  if (!matterCols.some((c) => c.name === "legal_plan_json")) {
    db.exec("ALTER TABLE matters ADD COLUMN legal_plan_json TEXT");
  }
  if (!matterCols.some((c) => c.name === "client_next_steps_json")) {
    db.exec("ALTER TABLE matters ADD COLUMN client_next_steps_json TEXT");
  }
  if (!matterCols.some((c) => c.name === "client_role_json")) {
    db.exec("ALTER TABLE matters ADD COLUMN client_role_json TEXT");
  }
  if (!matterCols.some((c) => c.name === "opposing_party_json")) {
    db.exec("ALTER TABLE matters ADD COLUMN opposing_party_json TEXT");
  }
  const docCols = db
    .prepare("PRAGMA table_info(documents)")
    .all() as Array<{ name: string }>;
  if (!docCols.some((c) => c.name === "relative_path")) {
    db.exec("ALTER TABLE documents ADD COLUMN relative_path TEXT");
  }
  if (!docCols.some((c) => c.name === "unreadable_pages_json")) {
    db.exec("ALTER TABLE documents ADD COLUMN unreadable_pages_json TEXT");
  }
  if (!docCols.some((c) => c.name === "ocr_pages_json")) {
    db.exec("ALTER TABLE documents ADD COLUMN ocr_pages_json TEXT");
  }
  if (!docCols.some((c) => c.name === "original_path")) {
    db.exec("ALTER TABLE documents ADD COLUMN original_path TEXT");
  }

  const pageCols = db
    .prepare("PRAGMA table_info(document_pages)")
    .all() as Array<{ name: string }>;
  if (!pageCols.some((c) => c.name === "readability_status")) {
    db.exec("ALTER TABLE document_pages ADD COLUMN readability_status TEXT");
  }
  if (!pageCols.some((c) => c.name === "uncertain_segments_json")) {
    db.exec("ALTER TABLE document_pages ADD COLUMN uncertain_segments_json TEXT");
  }

  const userCols = db
    .prepare("PRAGMA table_info(users)")
    .all() as Array<{ name: string }>;
  if (!userCols.some((c) => c.name === "avatar_data_url")) {
    db.exec("ALTER TABLE users ADD COLUMN avatar_data_url TEXT");
  }
  if (!userCols.some((c) => c.name === "preferences_json")) {
    db.exec("ALTER TABLE users ADD COLUMN preferences_json TEXT");
  }
}

export function getDb(): DatabaseSync {
  const dbPath =
    process.env.JA_DB_PATH || path.join(getDataDir(), "justice-amplified.db");

  if (globalForDb.__jaDb && globalForDb.__jaDbPath === dbPath) {
    if (globalForDb.__jaSchemaVersion !== SCHEMA_VERSION) {
      // initSchema is idempotent; re-running it applies new migrations in place.
      initSchema(globalForDb.__jaDb);
      globalForDb.__jaSchemaVersion = SCHEMA_VERSION;
    }
    return globalForDb.__jaDb;
  }

  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  initSchema(db);
  globalForDb.__jaDb = db;
  globalForDb.__jaDbPath = dbPath;
  globalForDb.__jaSchemaVersion = SCHEMA_VERSION;
  return db;
}

export function resetDbConnectionForTests() {
  if (globalForDb.__jaDb) {
    try {
      globalForDb.__jaDb.close();
    } catch {
      // ignore close errors in tests
    }
  }
  globalForDb.__jaDb = undefined;
  globalForDb.__jaDbPath = undefined;
}

function parseClientRole(raw: unknown): ClientRoleAssessment | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(String(raw)) as ClientRoleAssessment;
    return v && (v.role === "plaintiff" || v.role === "defendant" || v.role === "undetermined")
      ? { ...v, evidence: Array.isArray(v.evidence) ? v.evidence : [] }
      : undefined;
  } catch {
    return undefined;
  }
}

function parseOpposingPartyAssessment(raw: unknown): OpposingPartyAssessment | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(String(raw)) as OpposingPartyAssessment;
    return v && typeof v.name === "string" && v.name.trim().length > 0
      ? {
          ...v,
          aliases: Array.isArray(v.aliases) ? v.aliases : [],
          evidence: Array.isArray(v.evidence) ? v.evidence : [],
        }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Stores (or clears, with null) the assessment of which side the client is on. */
export function setClientRoleAssessment(
  id: string,
  assessment: ClientRoleAssessment | null
): Matter | null {
  const db = getDb();
  const res = db
    .prepare("UPDATE matters SET client_role_json = ?, updated_at = ? WHERE id = ?")
    .run(assessment ? JSON.stringify(assessment) : null, new Date().toISOString(), id);
  return res.changes ? getMatter(id) : null;
}

/** Stores (or clears, with null) the assessment of who the opposing party is. */
export function setOpposingPartyAssessment(
  id: string,
  assessment: OpposingPartyAssessment | null
): Matter | null {
  const db = getDb();
  const res = db
    .prepare("UPDATE matters SET opposing_party_json = ?, updated_at = ? WHERE id = ?")
    .run(assessment ? JSON.stringify(assessment) : null, new Date().toISOString(), id);
  return res.changes ? getMatter(id) : null;
}

function mapMatterRow(r: Record<string, unknown>): Matter {
  return {
    id: String(r.id),
    title: String(r.title),
    clientName: String(r.client_name),
    clientEmail: String(r.client_email),
    opposingParty: String(r.opposing_party),
    opposingAliases: JSON.parse(String(r.opposing_aliases_json || "[]")),
    jurisdiction: String(r.jurisdiction),
    disputeType: String(r.dispute_type),
    claimedAmountCents:
      r.claimed_amount_cents === null || r.claimed_amount_cents === undefined
        ? undefined
        : Number(r.claimed_amount_cents),
    hardDeadlineDate: r.hard_deadline_date ? String(r.hard_deadline_date) : undefined,
    hardDeadlineReason: r.hard_deadline_reason ? String(r.hard_deadline_reason) : undefined,
    clientSummary: String(r.client_summary),
    stage: String(r.stage) as Matter["stage"],
    urgency: String(r.urgency) as Matter["urgency"],
    conflictStatus: String(r.conflict_status) as Matter["conflictStatus"],
    conflictNotes: r.conflict_notes ? String(r.conflict_notes) : undefined,
    engagementAcknowledged: Boolean(r.engagement_acknowledged),
    extractionProvider: String(r.extraction_provider || "deterministic"),
    governingLaw: r.governing_law ? String(r.governing_law) : undefined,
    venueOrArbitration: r.venue_or_arbitration ? String(r.venue_or_arbitration) : undefined,
    curePeriodDays:
      r.cure_period_days === null || r.cure_period_days === undefined
        ? undefined
        : Number(r.cure_period_days),
    liabilityCapCents:
      r.liability_cap_cents === null || r.liability_cap_cents === undefined
        ? undefined
        : Number(r.liability_cap_cents),
    legalPlan: r.legal_plan_json
      ? JSON.parse(String(r.legal_plan_json))
      : undefined,
    clientNextSteps: r.client_next_steps_json
      ? (JSON.parse(String(r.client_next_steps_json)) as ClientNextStep[])
      : undefined,
    clientRole: parseClientRole(r.client_role_json),
    opposingPartyAssessment: parseOpposingPartyAssessment(r.opposing_party_json),
    ownerUserId: r.owner_user_id ? String(r.owner_user_id) : undefined,
    isSample: Boolean(r.is_sample),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapDocumentRow(r: Record<string, unknown>): UploadedDocument {
  return {
    id: String(r.id),
    matterId: String(r.matter_id),
    filename: String(r.filename),
    relativePath: r.relative_path ? String(r.relative_path) : undefined,
    mimeType: String(r.mime_type),
    sizeBytes: Number(r.size_bytes),
    sha256: String(r.sha256),
    docKind: String(r.doc_kind) as UploadedDocument["docKind"],
    ingestionStatus: String(r.ingestion_status) as UploadedDocument["ingestionStatus"],
    statusNote: r.status_note ? String(r.status_note) : undefined,
    duplicateOfDocId: r.duplicate_of_doc_id ? String(r.duplicate_of_doc_id) : undefined,
    pageCount: Number(r.page_count),
    unreadablePages: r.unreadable_pages_json
      ? (JSON.parse(String(r.unreadable_pages_json)) as number[])
      : undefined,
    ocrPages: r.ocr_pages_json
      ? (JSON.parse(String(r.ocr_pages_json)) as number[])
      : undefined,
    originalPath: r.original_path ? String(r.original_path) : undefined,
    storagePath: String(r.storage_path),
    uploadedAt: String(r.uploaded_at),
  };
}

function mapPageRow(r: Record<string, unknown>): DocumentPage {
  return {
    id: String(r.id),
    documentId: String(r.document_id),
    pageNumber: Number(r.page_number),
    textContent: String(r.text_content),
    readabilityStatus: r.readability_status
      ? (String(r.readability_status) as DocumentPage["readabilityStatus"])
      : undefined,
    uncertainSegments: r.uncertain_segments_json
      ? JSON.parse(String(r.uncertain_segments_json))
      : undefined,
    emailMeta: r.email_meta_json ? JSON.parse(String(r.email_meta_json)) : undefined,
  };
}

function mapFactRow(r: Record<string, unknown>): ExtractedFact {
  return {
    id: String(r.id),
    matterId: String(r.matter_id),
    category: String(r.category) as ExtractedFact["category"],
    elementKey: r.element_key ? (String(r.element_key) as ExtractedFact["elementKey"]) : undefined,
    title: String(r.title),
    summary: String(r.summary),
    eventDate: r.event_date ? String(r.event_date) : undefined,
    amountCents:
      r.amount_cents === null || r.amount_cents === undefined ? undefined : Number(r.amount_cents),
    sourceType: String(r.source_type) as ExtractedFact["sourceType"],
    verificationStatus: String(r.verification_status) as VerificationStatus,
    anchor: r.anchor_json ? JSON.parse(String(r.anchor_json)) : undefined,
    attorneyNote: r.attorney_note ? String(r.attorney_note) : undefined,
    createdAt: String(r.created_at),
  };
}

export function computeTrustMetrics(
  documents: UploadedDocument[],
  facts: ExtractedFact[],
  contradictions: ContradictionFlag[],
  questions: ClarificationQuestion[]
): TrustMetrics {
  const coverage: CoverageSummary = {
    totalFiles: documents.length,
    parsedOk: documents.filter((d) => d.ingestionStatus === "parsed_ok").length,
    ocrCompleted: documents.filter((d) => d.ingestionStatus === "ocr_completed").length,
    pendingAiScan: documents.filter((d) => d.ingestionStatus === "pending_ai_scan").length,
    ocrNeeded: documents.filter((d) => d.ingestionStatus === "ocr_needed").length,
    duplicates: documents.filter((d) => d.ingestionStatus === "duplicate").length,
    unreadableOrUnsupported: documents.filter(
      (d) =>
        d.ingestionStatus === "corrupt_unreadable" ||
        d.ingestionStatus === "unsupported" ||
        d.ingestionStatus === "ai_scan_failed"
    ).length,
  };

  const docClaimFacts = facts.filter((f) => f.sourceType !== "client_narrative");
  const verifiedQuoteFacts = facts.filter(
    (f) =>
      (f.verificationStatus === "verified_quote" ||
        f.verificationStatus === "attorney_approved") &&
      f.anchor &&
      f.anchor.matchConfidence !== "none"
  ).length;
  const attorneyApprovedFacts = facts.filter(
    (f) => f.verificationStatus === "attorney_approved"
  ).length;
  const attorneyRejectedFacts = facts.filter(
    (f) => f.verificationStatus === "attorney_rejected"
  ).length;
  const unverifiedInferenceFacts = facts.filter(
    (f) => f.verificationStatus === "unverified_inference"
  ).length;
  const uncertainScanFacts = facts.filter(
    (f) => f.verificationStatus === "uncertain_scan_quote"
  ).length;
  const clientClaimFacts = facts.filter(
    (f) => f.sourceType === "client_narrative"
  ).length;

  const provenancePassRate =
    docClaimFacts.length === 0
      ? 100
      : Math.round(
          ((docClaimFacts.length - unverifiedInferenceFacts - uncertainScanFacts) /
            docClaimFacts.length) *
            100
        );

  return {
    coverage,
    totalFacts: facts.length,
    verifiedQuoteFacts,
    attorneyApprovedFacts,
    attorneyRejectedFacts,
    unverifiedInferenceFacts,
    clientClaimFacts,
    provenancePassRate,
    unresolvedContradictions: contradictions.filter((c) => !c.resolved).length,
    pendingClarifications: questions.filter((q) => q.status === "pending").length,
  };
}

export function createMatter(matter: Matter): Matter {
  const db = getDb();
  db.prepare(
    `INSERT INTO matters (
      id, title, client_name, client_email, opposing_party, opposing_aliases_json,
      jurisdiction, dispute_type, claimed_amount_cents, hard_deadline_date, hard_deadline_reason,
      client_summary, stage, urgency, conflict_status, conflict_notes,
      engagement_acknowledged, extraction_provider, governing_law, venue_or_arbitration,
      cure_period_days, liability_cap_cents, legal_plan_json, client_next_steps_json, owner_user_id, is_sample, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    matter.id,
    matter.title,
    matter.clientName,
    matter.clientEmail,
    matter.opposingParty,
    JSON.stringify(matter.opposingAliases || []),
    matter.jurisdiction,
    matter.disputeType,
    matter.claimedAmountCents ?? null,
    matter.hardDeadlineDate ?? null,
    matter.hardDeadlineReason ?? null,
    matter.clientSummary,
    matter.stage,
    matter.urgency,
    matter.conflictStatus,
    matter.conflictNotes ?? null,
    matter.engagementAcknowledged ? 1 : 0,
    matter.extractionProvider,
    matter.governingLaw ?? null,
    matter.venueOrArbitration ?? null,
    matter.curePeriodDays ?? null,
    matter.liabilityCapCents ?? null,
    matter.legalPlan ? JSON.stringify(matter.legalPlan) : null,
    matter.clientNextSteps ? JSON.stringify(matter.clientNextSteps) : null,
    matter.ownerUserId ?? null,
    matter.isSample ? 1 : 0,
    matter.createdAt,
    matter.updatedAt
  );
  if (matter.ownerUserId) {
    grantMatterAccess(matter.id, matter.ownerUserId, "owner");
  }
  return matter;
}

export function getMatter(id: string): Matter | null {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM matters WHERE id = ?")
    .get(id) as Record<string, unknown> | undefined;
  return row ? mapMatterRow(row) : null;
}

export function listMatters(): Matter[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT * FROM matters ORDER BY updated_at DESC")
    .all() as Record<string, unknown>[];
  return rows.map(mapMatterRow);
}

export function updateMatterFields(
  id: string,
  patch: Partial<
    Pick<
      Matter,
      | "title"
      | "opposingParty"
      | "opposingAliases"
      | "opposingPartyAssessment"
      | "stage"
      | "urgency"
      | "conflictStatus"
      | "conflictNotes"
      | "extractionProvider"
      | "governingLaw"
      | "venueOrArbitration"
      | "curePeriodDays"
      | "liabilityCapCents"
      | "legalPlan"
      | "clientNextSteps"
    >
  >
): Matter | null {
  const current = getMatter(id);
  if (!current) return null;
  const next: Matter = {
    ...current,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  const db = getDb();
  db.prepare(
    `UPDATE matters SET
      title = ?, opposing_party = ?, opposing_aliases_json = ?, opposing_party_json = ?,
      stage = ?, urgency = ?, conflict_status = ?, conflict_notes = ?,
      extraction_provider = ?, governing_law = ?, venue_or_arbitration = ?,
      cure_period_days = ?, liability_cap_cents = ?, legal_plan_json = ?, client_next_steps_json = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    next.title,
    next.opposingParty,
    JSON.stringify(next.opposingAliases || []),
    next.opposingPartyAssessment ? JSON.stringify(next.opposingPartyAssessment) : null,
    next.stage,
    next.urgency,
    next.conflictStatus,
    next.conflictNotes ?? null,
    next.extractionProvider,
    next.governingLaw ?? null,
    next.venueOrArbitration ?? null,
    next.curePeriodDays ?? null,
    next.liabilityCapCents ?? null,
    next.legalPlan ? JSON.stringify(next.legalPlan) : null,
    next.clientNextSteps ? JSON.stringify(next.clientNextSteps) : null,
    next.updatedAt,
    id
  );
  return next;
}

function cleanupMatterDirectory(dir: string) {
  if (!fs.existsSync(dir)) return;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isFile()) {
        try {
          fs.chmodSync(full, 0o666);
        } catch {
          // ignore permission cleanup errors
        }
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore filesystem cleanup errors
  }
}

export function deleteMatter(id: string) {
  const db = getDb();
  db.prepare("DELETE FROM matters WHERE id = ?").run(id);
  cleanupMatterDirectory(path.join(getDataDir(), "originals", id));
  cleanupMatterDirectory(path.join(getDataDir(), "working", id));
  cleanupMatterDirectory(path.join(getDataDir(), "uploads", id));
}

export function findDocumentBySha(matterId: string, sha256: string): UploadedDocument | null {
  const db = getDb();
  const row = db
    .prepare(
      "SELECT * FROM documents WHERE matter_id = ? AND sha256 = ? AND ingestion_status != 'duplicate' LIMIT 1"
    )
    .get(matterId, sha256) as Record<string, unknown> | undefined;
  return row ? mapDocumentRow(row) : null;
}

export function insertDocumentWithPages(doc: UploadedDocument, pages: DocumentPage[]) {
  const db = getDb();
  db.prepare(
    `INSERT INTO documents (
      id, matter_id, filename, relative_path, mime_type, size_bytes, sha256,
      doc_kind, ingestion_status, status_note, duplicate_of_doc_id,
      page_count, unreadable_pages_json, ocr_pages_json, original_path, storage_path, uploaded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    doc.id,
    doc.matterId,
    doc.filename,
    doc.relativePath ?? null,
    doc.mimeType,
    doc.sizeBytes,
    doc.sha256,
    doc.docKind,
    doc.ingestionStatus,
    doc.statusNote ?? null,
    doc.duplicateOfDocId ?? null,
    doc.pageCount,
    doc.unreadablePages && doc.unreadablePages.length > 0
      ? JSON.stringify(doc.unreadablePages)
      : null,
    doc.ocrPages && doc.ocrPages.length > 0 ? JSON.stringify(doc.ocrPages) : null,
    doc.originalPath ?? null,
    doc.storagePath,
    doc.uploadedAt
  );

  const stmt = db.prepare(
    `INSERT INTO document_pages (id, document_id, page_number, text_content, readability_status, uncertain_segments_json, email_meta_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  for (const p of pages) {
    stmt.run(
      p.id,
      p.documentId,
      p.pageNumber,
      p.textContent,
      p.readabilityStatus ?? null,
      p.uncertainSegments && p.uncertainSegments.length > 0
        ? JSON.stringify(p.uncertainSegments)
        : null,
      p.emailMeta ? JSON.stringify(p.emailMeta) : null
    );
  }
}

export function updateDocumentScanResult(
  docId: string,
  updates: {
    docKind?: UploadedDocument["docKind"];
    ingestionStatus: UploadedDocument["ingestionStatus"];
    statusNote?: string;
    pageCount: number;
    unreadablePages?: number[];
    ocrPages?: number[];
  },
  pages: DocumentPage[]
) {
  const db = getDb();
  db.exec("BEGIN");
  try {
    db.prepare(
      `UPDATE documents SET
         doc_kind = COALESCE(?, doc_kind),
         ingestion_status = ?,
         status_note = ?,
         page_count = ?,
         unreadable_pages_json = ?,
         ocr_pages_json = ?
       WHERE id = ?`
    ).run(
      updates.docKind ?? null,
      updates.ingestionStatus,
      updates.statusNote ?? null,
      updates.pageCount,
      updates.unreadablePages && updates.unreadablePages.length > 0
        ? JSON.stringify(updates.unreadablePages)
        : null,
      updates.ocrPages && updates.ocrPages.length > 0
        ? JSON.stringify(updates.ocrPages)
        : null,
      docId
    );

    db.prepare("DELETE FROM document_pages WHERE document_id = ?").run(docId);
    const stmt = db.prepare(
      `INSERT INTO document_pages (id, document_id, page_number, text_content, readability_status, uncertain_segments_json, email_meta_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    for (const p of pages) {
      stmt.run(
        p.id,
        docId,
        p.pageNumber,
        p.textContent,
        p.readabilityStatus ?? null,
        p.uncertainSegments && p.uncertainSegments.length > 0
          ? JSON.stringify(p.uncertainSegments)
          : null,
        p.emailMeta ? JSON.stringify(p.emailMeta) : null
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function getDocument(matterId: string, docId: string): UploadedDocument | null {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM documents WHERE id = ? AND matter_id = ?")
    .get(docId, matterId) as Record<string, unknown> | undefined;
  return row ? mapDocumentRow(row) : null;
}

export function listDocumentsByMatter(matterId: string): UploadedDocument[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT * FROM documents WHERE matter_id = ? ORDER BY uploaded_at ASC")
    .all(matterId) as Record<string, unknown>[];
  return rows.map(mapDocumentRow);
}

export function listPagesByMatter(matterId: string): Record<string, DocumentPage[]> {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT dp.* FROM document_pages dp
       JOIN documents d ON d.id = dp.document_id
       WHERE d.matter_id = ?
       ORDER BY dp.document_id ASC, dp.page_number ASC`
    )
    .all(matterId) as Record<string, unknown>[];
  const map: Record<string, DocumentPage[]> = {};
  for (const r of rows) {
    const p = mapPageRow(r);
    if (!map[p.documentId]) map[p.documentId] = [];
    map[p.documentId].push(p);
  }
  return map;
}

export function replaceMatterAnalysis(
  matterId: string,
  facts: ExtractedFact[],
  elements: DisputeElementAssessment[],
  contradictions: ContradictionFlag[],
  questions: ClarificationQuestion[]
) {
  const db = getDb();
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM facts WHERE matter_id = ?").run(matterId);
    db.prepare("DELETE FROM dispute_elements WHERE matter_id = ?").run(matterId);
    db.prepare("DELETE FROM contradictions WHERE matter_id = ?").run(matterId);
    db.prepare("DELETE FROM clarification_questions WHERE matter_id = ?").run(matterId);

    const fStmt = db.prepare(
      `INSERT INTO facts (
        id, matter_id, category, element_key, title, summary, event_date,
        amount_cents, source_type, verification_status, anchor_json, attorney_note, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const f of facts) {
      fStmt.run(
        f.id,
        f.matterId,
        f.category,
        f.elementKey ?? null,
        f.title,
        f.summary,
        f.eventDate ?? null,
        f.amountCents ?? null,
        f.sourceType,
        f.verificationStatus,
        f.anchor ? JSON.stringify(f.anchor) : null,
        f.attorneyNote ?? null,
        f.createdAt
      );
    }

    const eStmt = db.prepare(
      `INSERT INTO dispute_elements (
        id, matter_id, element_key, label, status, summary, supporting_fact_ids_json, missing_details_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const e of elements) {
      eStmt.run(
        e.id,
        e.matterId,
        e.elementKey,
        e.label,
        e.status,
        e.summary,
        JSON.stringify(e.supportingFactIds),
        JSON.stringify(e.missingDetails)
      );
    }

    const cStmt = db.prepare(
      `INSERT INTO contradictions (
        id, matter_id, severity, title, description, related_fact_ids_json, resolved
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    for (const c of contradictions) {
      cStmt.run(
        c.id,
        c.matterId,
        c.severity,
        c.title,
        c.description,
        JSON.stringify(c.relatedFactIds),
        c.resolved ? 1 : 0
      );
    }

    const qStmt = db.prepare(
      `INSERT INTO clarification_questions (
        id, matter_id, question, reason, related_fact_id, status, client_answer, answered_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const q of questions) {
      qStmt.run(
        q.id,
        q.matterId,
        q.question,
        q.reason,
        q.relatedFactId ?? null,
        q.status,
        q.clientAnswer ?? null,
        q.answeredAt ?? null
      );
    }

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function updateFactVerification(
  matterId: string,
  factId: string,
  patch: {
    verificationStatus: VerificationStatus;
    summary?: string;
    attorneyNote?: string;
  }
): ExtractedFact | null {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM facts WHERE id = ? AND matter_id = ?")
    .get(factId, matterId) as Record<string, unknown> | undefined;
  if (!row) return null;
  const current = mapFactRow(row);
  const nextSummary = patch.summary !== undefined ? patch.summary : current.summary;
  const nextNote = patch.attorneyNote !== undefined ? patch.attorneyNote : current.attorneyNote;

  db.prepare(
    `UPDATE facts SET verification_status = ?, summary = ?, attorney_note = ? WHERE id = ? AND matter_id = ?`
  ).run(patch.verificationStatus, nextSummary, nextNote ?? null, factId, matterId);

  return {
    ...current,
    verificationStatus: patch.verificationStatus,
    summary: nextSummary,
    attorneyNote: nextNote,
  };
}

export function insertClarificationQuestion(q: ClarificationQuestion) {
  const db = getDb();
  db.prepare(
    `INSERT INTO clarification_questions (
      id, matter_id, question, reason, related_fact_id, status, client_answer, answered_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    q.id,
    q.matterId,
    q.question,
    q.reason,
    q.relatedFactId ?? null,
    q.status,
    q.clientAnswer ?? null,
    q.answeredAt ?? null
  );
}

export function answerClarificationQuestion(
  matterId: string,
  questionId: string,
  clientAnswer: string
): ClarificationQuestion | null {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM clarification_questions WHERE id = ? AND matter_id = ?")
    .get(questionId, matterId) as Record<string, unknown> | undefined;
  if (!row) return null;
  const answeredAt = new Date().toISOString();
  db.prepare(
    `UPDATE clarification_questions SET status = 'answered', client_answer = ?, answered_at = ?
     WHERE id = ? AND matter_id = ?`
  ).run(clientAnswer, answeredAt, questionId, matterId);

  return {
    id: String(row.id),
    matterId: String(row.matter_id),
    question: String(row.question),
    reason: String(row.reason),
    relatedFactId: row.related_fact_id ? String(row.related_fact_id) : undefined,
    status: "answered",
    clientAnswer,
    answeredAt,
  };
}

export function toggleContradictionResolved(
  matterId: string,
  contradictionId: string,
  resolved: boolean
): boolean {
  const db = getDb();
  const result = db
    .prepare(`UPDATE contradictions SET resolved = ? WHERE id = ? AND matter_id = ?`)
    .run(resolved ? 1 : 0, contradictionId, matterId);
  return Number(result.changes) > 0;
}

export function addAuditEvent(
  matterId: string,
  actor: AuditEvent["actor"],
  action: string,
  detail: string
): AuditEvent {
  const db = getDb();
  const ev: AuditEvent = {
    id: crypto.randomUUID(),
    matterId,
    actor,
    action,
    detail,
    createdAt: new Date().toISOString(),
  };
  db.prepare(
    `INSERT INTO audit_events (id, matter_id, actor, action, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(ev.id, ev.matterId, ev.actor, ev.action, ev.detail, ev.createdAt);
  return ev;
}

export function addStageTiming(
  matterId: string,
  stage: PilotStageTiming["stage"],
  durationMs: number,
  actor: PilotStageTiming["actor"],
  notes?: string
): PilotStageTiming {
  const db = getDb();
  const t: PilotStageTiming = {
    id: crypto.randomUUID(),
    matterId,
    stage,
    durationMs: Math.max(0, Math.round(durationMs)),
    actor,
    notes,
    recordedAt: new Date().toISOString(),
  };
  db.prepare(
    `INSERT INTO pilot_stage_timings (id, matter_id, stage, duration_ms, actor, notes, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(t.id, t.matterId, t.stage, t.durationMs, t.actor, t.notes ?? null, t.recordedAt);
  return t;
}

export function listFactsByMatter(matterId: string): ExtractedFact[] {
  const rows = getDb()
    .prepare(
      "SELECT * FROM facts WHERE matter_id = ? ORDER BY COALESCE(event_date, '9999-99-99') ASC, created_at ASC"
    )
    .all(matterId) as Record<string, unknown>[];
  return rows.map(mapFactRow);
}

export function listContradictionsByMatter(matterId: string): ContradictionFlag[] {
  const rows = getDb()
    .prepare("SELECT * FROM contradictions WHERE matter_id = ?")
    .all(matterId) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    matterId: String(r.matter_id),
    severity: String(r.severity) as ContradictionFlag["severity"],
    title: String(r.title),
    description: String(r.description),
    relatedFactIds: JSON.parse(String(r.related_fact_ids_json || "[]")),
    resolved: Boolean(r.resolved),
  }));
}

export function listQuestionsByMatter(matterId: string): ClarificationQuestion[] {
  const rows = getDb()
    .prepare("SELECT * FROM clarification_questions WHERE matter_id = ?")
    .all(matterId) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    matterId: String(r.matter_id),
    question: String(r.question),
    reason: String(r.reason),
    relatedFactId: r.related_fact_id ? String(r.related_fact_id) : undefined,
    status: String(r.status) as ClarificationQuestion["status"],
    clientAnswer: r.client_answer ? String(r.client_answer) : undefined,
    answeredAt: r.answered_at ? String(r.answered_at) : undefined,
  }));
}

/**
 * Record a pipeline status alert (failure / pending) WITHOUT touching the
 * existing facts, questions or attorney review. Earlier alerts with any of
 * `replaceTitles` are removed first so repeated failures don't pile up.
 */
export function setSystemAlert(
  flag: ContradictionFlag,
  replaceTitles: string[]
) {
  const db = getDb();
  db.exec("BEGIN");
  try {
    const del = db.prepare(
      "DELETE FROM contradictions WHERE matter_id = ? AND title = ?"
    );
    for (const t of new Set([...replaceTitles, flag.title])) {
      del.run(flag.matterId, t);
    }
    db.prepare(
      `INSERT INTO contradictions (
        id, matter_id, severity, title, description, related_fact_ids_json, resolved
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      flag.id,
      flag.matterId,
      flag.severity,
      flag.title,
      flag.description,
      JSON.stringify(flag.relatedFactIds),
      flag.resolved ? 1 : 0
    );
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Remove the AI-generated strategy plan, which clients must not see. */
export function redactMatterForUser(matter: Matter, user: UserAccount): Matter {
  if (user.role === "attorney" || user.role === "staff" || user.role === "admin") {
    return matter;
  }
  if (!matter.legalPlan) return matter;
  const { legalPlan: _omit, ...rest } = matter;
  void _omit;
  return rest;
}

/** The workspace as the given user may see it (clients get no legal plan). */
export function getMatterWorkspaceForUser(
  matterId: string,
  user: UserAccount
): MatterWorkspace | null {
  const ws = getMatterWorkspace(matterId);
  if (!ws) return null;
  return { ...ws, matter: redactMatterForUser(ws.matter, user) };
}

export function listTimingsByMatter(matterId: string): PilotStageTiming[] {
  const rows = getDb()
    .prepare("SELECT * FROM pilot_stage_timings WHERE matter_id = ? ORDER BY recorded_at ASC")
    .all(matterId) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    matterId: String(r.matter_id),
    stage: String(r.stage) as PilotStageTiming["stage"],
    durationMs: Number(r.duration_ms),
    actor: String(r.actor) as PilotStageTiming["actor"],
    notes: r.notes ? String(r.notes) : undefined,
    recordedAt: String(r.recorded_at),
  }));
}

export function getMatterWorkspace(matterId: string): MatterWorkspace | null {
  const matter = getMatter(matterId);
  if (!matter) return null;
  const db = getDb();

  const documents = listDocumentsByMatter(matterId);
  const pagesByDocument = listPagesByMatter(matterId);

  const facts = listFactsByMatter(matterId);

  const elementRows = db
    .prepare("SELECT * FROM dispute_elements WHERE matter_id = ?")
    .all(matterId) as Record<string, unknown>[];
  const elements: DisputeElementAssessment[] = elementRows.map((r) => ({
    id: String(r.id),
    matterId: String(r.matter_id),
    elementKey: String(r.element_key) as DisputeElementAssessment["elementKey"],
    label: String(r.label),
    status: String(r.status) as DisputeElementAssessment["status"],
    summary: String(r.summary),
    supportingFactIds: JSON.parse(String(r.supporting_fact_ids_json || "[]")),
    missingDetails: JSON.parse(String(r.missing_details_json || "[]")),
  }));

  const contradictions = listContradictionsByMatter(matterId);
  const questions = listQuestionsByMatter(matterId);

  const auditRows = db
    .prepare("SELECT * FROM audit_events WHERE matter_id = ? ORDER BY created_at DESC")
    .all(matterId) as Record<string, unknown>[];
  const auditEvents: AuditEvent[] = auditRows.map((r) => ({
    id: String(r.id),
    matterId: String(r.matter_id),
    actor: String(r.actor) as AuditEvent["actor"],
    action: String(r.action),
    detail: String(r.detail),
    createdAt: String(r.created_at),
  }));

  const timings = listTimingsByMatter(matterId);
  const deadlines = listDeadlinesByMatter(matterId);

  const metrics = computeTrustMetrics(documents, facts, contradictions, questions);

  return {
    matter,
    documents: documents.map(scrubDocument),
    pagesByDocument,
    facts,
    elements,
    contradictions: contradictions.map(scrubRiskFlag),
    questions,
    auditEvents: auditEvents.map(scrubAuditEvent),
    timings,
    deadlines,
    metrics,
    analysisJob: getMatterAnalysisStatus(matterId),
  };
}

function mapDeadlineRow(r: Record<string, unknown>): MatterDeadline {
  return {
    id: String(r.id),
    matterId: String(r.matter_id),
    title: String(r.title),
    dueDate: String(r.due_date),
    kind: String(r.kind) as DeadlineKind,
    priority: String(r.priority || "normal") as MatterDeadline["priority"],
    description: r.description ? String(r.description) : undefined,
    completed: Boolean(r.completed),
    source: String(r.source || "user") as MatterDeadline["source"],
    relatedFactId: r.related_fact_id ? String(r.related_fact_id) : undefined,
    createdAt: String(r.created_at),
  };
}

export function listDeadlinesByMatter(matterId: string): MatterDeadline[] {
  const rows = getDb()
    .prepare(
      "SELECT * FROM matter_deadlines WHERE matter_id = ? ORDER BY due_date ASC, created_at ASC"
    )
    .all(matterId) as Record<string, unknown>[];
  return rows.map(mapDeadlineRow);
}

export function insertDeadline(d: MatterDeadline): MatterDeadline {
  getDb()
    .prepare(
      `INSERT INTO matter_deadlines (
        id, matter_id, title, due_date, kind, priority, description, completed, source, related_fact_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      d.id,
      d.matterId,
      d.title,
      d.dueDate,
      d.kind,
      d.priority,
      d.description ?? null,
      d.completed ? 1 : 0,
      d.source,
      d.relatedFactId ?? null,
      d.createdAt
    );
  return d;
}

export function updateDeadline(
  matterId: string,
  deadlineId: string,
  patch: Partial<
    Pick<MatterDeadline, "title" | "dueDate" | "kind" | "priority" | "description" | "completed">
  >
): MatterDeadline | null {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM matter_deadlines WHERE id = ? AND matter_id = ?")
    .get(deadlineId, matterId) as Record<string, unknown> | undefined;
  if (!row) return null;
  const current = mapDeadlineRow(row);
  const next: MatterDeadline = {
    ...current,
    ...patch,
  };
  db.prepare(
    `UPDATE matter_deadlines SET
      title = ?, due_date = ?, kind = ?, priority = ?, description = ?, completed = ?
     WHERE id = ? AND matter_id = ?`
  ).run(
    next.title,
    next.dueDate,
    next.kind,
    next.priority,
    next.description ?? null,
    next.completed ? 1 : 0,
    deadlineId,
    matterId
  );
  return next;
}

export function deleteDeadline(matterId: string, deadlineId: string): boolean {
  const res = getDb()
    .prepare("DELETE FROM matter_deadlines WHERE id = ? AND matter_id = ?")
    .run(deadlineId, matterId);
  return Number(res.changes) > 0;
}

/**
 * Syncs system-derived deadlines (intake hard deadline & AI-extracted deadline
 * facts) without wiping user-created deadlines or losing completion checkmarks.
 */
export function syncDerivedDeadlines(
  matter: Matter,
  facts: ExtractedFact[]
): MatterDeadline[] {
  const db = getDb();
  const existing = listDeadlinesByMatter(matter.id);
  const existingUser = existing.filter((d) => d.source === "user");
  const prevByKey = new Map<string, MatterDeadline>();
  for (const d of existing.filter((x) => x.source !== "user")) {
    prevByKey.set(`${d.source}|${d.dueDate}|${d.title.toLowerCase()}`, d);
  }

  const nextDerived: MatterDeadline[] = [];
  const now = new Date().toISOString();

  if (matter.hardDeadlineDate && /^\d{4}-\d{2}-\d{2}/.test(matter.hardDeadlineDate)) {
    const dueDate = matter.hardDeadlineDate.slice(0, 10);
    const title = matter.hardDeadlineReason?.trim() || "Reported Hard Legal Deadline";
    const prev = prevByKey.get(`intake|${dueDate}|${title.toLowerCase()}`);
    nextDerived.push({
      id: prev?.id ?? crypto.randomUUID(),
      matterId: matter.id,
      title,
      dueDate,
      kind: "hard_deadline",
      priority: matter.urgency === "critical_deadline" ? "critical" : "high",
      description: "Reported during case intake.",
      completed: prev?.completed ?? false,
      source: "intake",
      createdAt: prev?.createdAt ?? now,
    });
  }

  for (const f of facts) {
    if (f.verificationStatus === "attorney_rejected") continue;
    if (!f.eventDate || !/^\d{4}-\d{2}-\d{2}/.test(f.eventDate)) continue;
    if (f.category !== "deadline" && f.category !== "notice") continue;

    const dueDate = f.eventDate.slice(0, 10);
    const kind: DeadlineKind =
      f.category === "deadline" ? "response_due" : "cure_window";
    const prev = prevByKey.get(`ai|${dueDate}|${f.title.toLowerCase()}`);
    nextDerived.push({
      id: prev?.id ?? crypto.randomUUID(),
      matterId: matter.id,
      title: f.title,
      dueDate,
      kind,
      priority: f.category === "deadline" ? "high" : "normal",
      description: f.summary,
      completed: prev?.completed ?? false,
      source: "ai",
      relatedFactId: f.id,
      createdAt: prev?.createdAt ?? now,
    });

    // If a notice date exists and a cure period is known, compute the cure window expiration date.
    if (f.category === "notice" && matter.curePeriodDays && matter.curePeriodDays > 0) {
      const base = new Date(`${dueDate}T00:00:00Z`);
      if (!Number.isNaN(base.getTime())) {
        base.setUTCDate(base.getUTCDate() + matter.curePeriodDays);
        const cureEnd = base.toISOString().slice(0, 10);
        const cureTitle = `${matter.curePeriodDays}-Day Cure Period Ends (${f.title})`;
        const prevCure = prevByKey.get(`ai|${cureEnd}|${cureTitle.toLowerCase()}`);
        nextDerived.push({
          id: prevCure?.id ?? crypto.randomUUID(),
          matterId: matter.id,
          title: cureTitle,
          dueDate: cureEnd,
          kind: "cure_window",
          priority: "critical",
          description: `Calculated ${matter.curePeriodDays} calendar days from ${dueDate}.`,
          completed: prevCure?.completed ?? false,
          source: "ai",
          relatedFactId: f.id,
          createdAt: prevCure?.createdAt ?? now,
        });
      }
    }
  }

  db.exec("BEGIN");
  try {
    db.prepare(
      "DELETE FROM matter_deadlines WHERE matter_id = ? AND source != 'user'"
    ).run(matter.id);
    const stmt = db.prepare(
      `INSERT INTO matter_deadlines (
        id, matter_id, title, due_date, kind, priority, description, completed, source, related_fact_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const d of nextDerived) {
      stmt.run(
        d.id,
        d.matterId,
        d.title,
        d.dueDate,
        d.kind,
        d.priority,
        d.description ?? null,
        d.completed ? 1 : 0,
        d.source,
        d.relatedFactId ?? null,
        d.createdAt
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  return [...existingUser, ...nextDerived].sort((a, b) =>
    a.dueDate.localeCompare(b.dueDate)
  );
}

export function listChatMessages(
  matterId: string,
  userId: string
): MatterChatMessage[] {
  const rows = getDb()
    .prepare(
      "SELECT * FROM matter_chat_messages WHERE matter_id = ? AND user_id = ? ORDER BY created_at ASC"
    )
    .all(matterId, userId) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    matterId: String(r.matter_id),
    userId: String(r.user_id),
    role: String(r.role) as MatterChatMessage["role"],
    content: String(r.content),
    citations: r.citations_json
      ? (JSON.parse(String(r.citations_json)) as SourceQuoteAnchor[])
      : undefined,
    createdAt: String(r.created_at),
  }));
}

export function insertChatMessage(msg: MatterChatMessage): MatterChatMessage {
  getDb()
    .prepare(
      `INSERT INTO matter_chat_messages (id, matter_id, user_id, role, content, citations_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      msg.id,
      msg.matterId,
      msg.userId,
      msg.role,
      msg.content,
      msg.citations && msg.citations.length > 0 ? JSON.stringify(msg.citations) : null,
      msg.createdAt
    );
  return msg;
}

export function clearChatMessages(matterId: string, userId: string): void {
  getDb()
    .prepare("DELETE FROM matter_chat_messages WHERE matter_id = ? AND user_id = ?")
    .run(matterId, userId);
}

export function listMatterQueue(user?: UserAccount | null): MatterQueueItem[] {
  const matters = listMatters();
  const isAdmin = user?.role === "admin";
  const ownerMap = new Map<string, MatterOwnerSummary>();
  if (isAdmin) {
    const userRows = getDb()
      .prepare("SELECT id, full_name, email, role, organization FROM users")
      .all() as Array<Record<string, unknown>>;
    for (const r of userRows) {
      ownerMap.set(String(r.id), {
        id: String(r.id),
        fullName: String(r.full_name),
        email: String(r.email),
        role: String(r.role) as UserRole,
        organization: r.organization ? String(r.organization) : undefined,
      });
    }
  }

  const items: MatterQueueItem[] = [];
  for (const m of matters) {
    if (user && !canUserAccessMatter(user, m)) continue;
    // Only what the dashboard shows: no page text, elements or audit trail.
    const metrics = computeTrustMetrics(
      listDocumentsByMatter(m.id),
      listFactsByMatter(m.id),
      listContradictionsByMatter(m.id),
      listQuestionsByMatter(m.id)
    );
    const timings = listTimingsByMatter(m.id);
    const totalAttorneyReviewMs = timings
      .filter((t) => t.stage === "attorney_review")
      .reduce((acc, t) => acc + t.durationMs, 0);
    const totalPipelineMs = timings
      .filter((t) => t.stage === "ai_pipeline")
      .reduce((acc, t) => acc + t.durationMs, 0);
    items.push({
      matter: user ? redactMatterForUser(m, user) : m,
      metrics,
      totalAttorneyReviewMs,
      totalPipelineMs,
      analysisJob: getMatterAnalysisStatus(m.id),
      ...(isAdmin && m.ownerUserId ? { owner: ownerMap.get(m.ownerUserId) } : {}),
    });
  }
  return items;
}

export function grantMatterAccess(
  matterId: string,
  userId: string,
  accessRole: "owner" | "attorney" | "staff" | "viewer" = "owner"
) {
  const db = getDb();
  db.prepare(
    `INSERT OR REPLACE INTO matter_access (matter_id, user_id, access_role, granted_at)
     VALUES (?, ?, ?, ?)`
  ).run(matterId, userId, accessRole, new Date().toISOString());
}

export function revokeMatterAccess(matterId: string, userId: string): boolean {
  const res = getDb()
    .prepare("DELETE FROM matter_access WHERE matter_id = ? AND user_id = ?")
    .run(matterId, userId);
  return Number(res.changes) > 0;
}

export function listMatterAccessUsers(matterId: string): Array<{
  userId: string;
  email: string;
  fullName: string;
  role: UserRole;
  accessRole: string;
  grantedAt: string;
}> {
  const rows = getDb()
    .prepare(
      `SELECT ma.user_id, ma.access_role, ma.granted_at, u.email, u.full_name, u.role
       FROM matter_access ma
       JOIN users u ON u.id = ma.user_id
       WHERE ma.matter_id = ?
       ORDER BY ma.granted_at ASC`
    )
    .all(matterId) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    userId: String(r.user_id),
    email: String(r.email),
    fullName: String(r.full_name),
    role: String(r.role) as UserRole,
    accessRole: String(r.access_role),
    grantedAt: String(r.granted_at),
  }));
}

export function canUserAccessMatter(
  user: UserAccount,
  matterOrId: Matter | string
): boolean {
  const matter =
    typeof matterOrId === "string" ? getMatter(matterOrId) : matterOrId;
  if (!matter) return false;

  // Platform admins have full cross-case oversight access (audited at API boundaries).
  if (user.role === "admin") {
    return true;
  }

  // All non-admin accounts (client, attorney, staff) are strictly scoped to
  // matters they own or were explicitly granted access to via matter_access.
  if (matter.ownerUserId && matter.ownerUserId === user.id) {
    return true;
  }
  const db = getDb();
  const row = db
    .prepare(
      "SELECT 1 FROM matter_access WHERE matter_id = ? AND user_id = ? LIMIT 1"
    )
    .get(matter.id, user.id);
  return Boolean(row);
}

export function hasRecentSecurityEvent(params: {
  userId: string;
  eventType: string;
  targetMatterId: string;
  withinMs: number;
}): boolean {
  const cutoff = new Date(Date.now() - params.withinMs).toISOString();
  const row = getDb()
    .prepare(
      `SELECT 1 FROM security_audit_logs
       WHERE user_id = ? AND event_type = ? AND target_matter_id = ? AND created_at >= ?
       LIMIT 1`
    )
    .get(params.userId, params.eventType, params.targetMatterId, cutoff);
  return Boolean(row);
}

export function listAllUsersWithMatterCounts(): Array<
  UserAccount & { ownedMatterCount: number }
> {
  const rows = getDb()
    .prepare(
      `SELECT u.*, (SELECT COUNT(*) FROM matters m WHERE m.owner_user_id = u.id) AS owned_matter_count
       FROM users u
       ORDER BY u.created_at DESC`
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    ...mapUserRow(r),
    ownedMatterCount: Number(r.owned_matter_count || 0),
  }));
}

export function updateUserAdminFields(
  userId: string,
  patch: { role?: UserRole; isActive?: boolean }
): UserAccount | null {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM users WHERE id = ? LIMIT 1")
    .get(userId) as Record<string, unknown> | undefined;
  if (!row) return null;

  const nextRole = patch.role ?? (String(row.role) as UserRole);
  const nextActive =
    patch.isActive !== undefined ? (patch.isActive ? 1 : 0) : Number(row.is_active);

  db.prepare("UPDATE users SET role = ?, is_active = ? WHERE id = ?").run(
    nextRole,
    nextActive,
    userId
  );

  const updated = db
    .prepare("SELECT * FROM users WHERE id = ? LIMIT 1")
    .get(userId) as Record<string, unknown>;
  return mapUserRow(updated);
}

export function logSecurityEvent(params: {
  userId?: string;
  eventType: string;
  targetMatterId?: string;
  detail: string;
}): SecurityAuditLog {
  const db = getDb();
  const entry: SecurityAuditLog = {
    id: crypto.randomUUID(),
    userId: params.userId,
    eventType: params.eventType,
    targetMatterId: params.targetMatterId,
    detail: params.detail,
    createdAt: new Date().toISOString(),
  };
  db.prepare(
    `INSERT INTO security_audit_logs (id, user_id, event_type, target_matter_id, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    entry.id,
    entry.userId ?? null,
    entry.eventType,
    entry.targetMatterId ?? null,
    entry.detail,
    entry.createdAt
  );
  return entry;
}

export function listSecurityLogs(limit = 50): SecurityAuditLog[] {
  const db = getDb();
  const rows = db
    .prepare(
      "SELECT * FROM security_audit_logs ORDER BY created_at DESC LIMIT ?"
    )
    .all(limit) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    userId: r.user_id ? String(r.user_id) : undefined,
    eventType: String(r.event_type),
    targetMatterId: r.target_matter_id ? String(r.target_matter_id) : undefined,
    detail: String(r.detail),
    createdAt: String(r.created_at),
  }));
}

export function mapUserRow(r: Record<string, unknown>): UserAccount {
  return {
    id: String(r.id),
    email: String(r.email),
    fullName: String(r.full_name),
    role: String(r.role) as UserRole,
    organization: r.organization ? String(r.organization) : undefined,
    avatarDataUrl: r.avatar_data_url ? String(r.avatar_data_url) : undefined,
    preferences: r.preferences_json
      ? JSON.parse(String(r.preferences_json))
      : undefined,
    isActive: Boolean(r.is_active),
    createdAt: String(r.created_at),
    lastLoginAt: r.last_login_at ? String(r.last_login_at) : undefined,
  };
}
