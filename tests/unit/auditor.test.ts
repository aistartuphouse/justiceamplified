import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createMatter,
  getMatter,
  resetDbConnectionForTests,
  setClientRoleAssessment,
} from "@/lib/domain/db";
import { processMatterUploads, reanalyzeMatter } from "@/lib/pipeline/run-pipeline";

describe("Pure AI Document Scan & Analysis Pipeline (via OpenAI Responses HTTP client)", () => {
  let tmpDir: string;
  let server: http.Server;
  let baseUrl: string;
  let capturedPdfInputs = 0;
  let sawGuessedPageText = false;
  let rolePrompts = 0;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ja-ai-pipe-"));
    process.env.DATA_DIR = tmpDir;
    process.env.JA_DB_PATH = path.join(tmpDir, "test.db");
    capturedPdfInputs = 0;
    sawGuessedPageText = false;
    rolePrompts = 0;

    // Spin up local OpenAI Responses API server to test real SDK HTTP integration
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const bodyRaw = Buffer.concat(chunks).toString("utf8");
        const body = JSON.parse(bodyRaw || "{}");
        const allInputs = Array.isArray(body?.input) ? body.input : [];
        const userMsg = allInputs.find((m: { role?: string }) => m.role === "user") || allInputs[0];
        const userContent = userMsg?.content;
        const promptText = Array.isArray(userContent)
          ? userContent.map((c: { text?: string }) => c.text || "").join("\n")
          : String(userContent || "");

        const hasPdfFile =
          Array.isArray(userContent) &&
          userContent.some(
            (c: { type?: string; file_data?: string }) =>
              c.type === "input_file" &&
              String(c.file_data || "").startsWith("data:application/pdf;base64,")
          );
        if (hasPdfFile) capturedPdfInputs++;

        let jsonOutput: unknown;
        if (promptText.includes("Decide which side of this dispute the CLIENT is on")) {
          // Final analysis step: which side the client is on.
          rolePrompts++;
          const csvDocId = promptText.match(/\[DOC id="([^"]+)" name="Ledger\.csv"/)?.[1] || "";
          jsonOutput = {
            role: "plaintiff",
            confidence: "high",
            rationale: "The ledger shows Beta LLC owes the client an unpaid invoice.",
            evidence: [{ documentId: csvDocId, pageNumber: 1, verbatimQuote: "2026-02-01,INV-101,$20000.00" }],
          };
        } else if (promptText.includes("Scan every page of this PDF working copy")) {
          // Stage 1A: Page 1 crisp, Page 2 read with one blurry line flagged, Page 3
          // illegible (the model still returns a guess, which must never be used)
          jsonOutput = {
            docKind: "contract",
            pages: [
              {
                pageNumber: 1,
                status: "parsed_ok",
                textContent:
                  "MASTER SERVICES AGREEMENT. Effective Date: 2026-01-15. Signed by /s/ Alice Smith. Section 8.1: 15 days written notice to cure. Section 10.1: State of California.",
              },
              {
                pageNumber: 2,
                status: "partial_artifacts",
                textContent:
                  "Section 14.2: Aggregate liability cap shall not exceed $50,000. Signed [illegible day] Jan 2026.",
                uncertainLines: [
                  {
                    snippet: "Signed [illegible day] Jan 2026.",
                    reason: "Blurry ink stamp obscures exact signature day",
                    confidence: "low",
                  },
                ],
              },
              {
                pageNumber: 3,
                status: "unreadable",
                textContent: "GUESSED PAGE THREE: Payment schedule of $99,999 due on signing.",
              },
            ],
            unreadablePages: [3],
          };
        } else if (promptText.includes("Scan and parse this working copy file")) {
          // Stage 1B: AI scans the CSV working copy
          jsonOutput = {
            docKind: "invoice_ledger",
            pages: [
              {
                pageNumber: 1,
                status: "parsed_ok",
                textContent:
                  "Date,Reference,Amount\n2026-02-01,INV-101,$20000.00\n2026-02-15,PAY-01,-$5000.00",
              },
            ],
            unreadablePages: [],
          };
        } else {
          // Stage 2: AI receives Page 2 text despite artifacts + blurry-line warning + Page 3 gap, and produces legalPlan
          const docMatch = promptText.match(/\[DOC id="([^"]+)" name="[^"]*\.pdf"/);
          const pdfDocId = docMatch?.[1] || "";
          const hasPage2Text = promptText.includes("Aggregate liability cap shall not exceed $50,000");
          const hasBlurryWarning = promptText.includes("Blurry ink stamp obscures exact signature day");
          if (promptText.includes("GUESSED PAGE THREE")) sawGuessedPageText = true;
          jsonOutput = {
            governingLaw: "California",
            venueOrArbitration: null,
            curePeriodDays: 15,
            liabilityCapCents: hasPage2Text ? 5000000 : null,
            facts: [
              {
                category: "contract_term",
                elementKey: "formation",
                title: "California Governing Law Clause",
                summary: "Agreement is governed by California law.",
                eventDate: "2026-01-15",
                amountCents: null,
                documentId: pdfDocId,
                pageNumber: 1,
                verbatimQuote: "Section 10.1: State of California.",
              },
              ...(hasPage2Text
                ? [
                    {
                      category: "contract_term",
                      elementKey: "damages_and_caps",
                      title: "Liability Cap (Recovered from Artifact Page 2)",
                      summary: "Cap is $50,000.",
                      eventDate: null,
                      amountCents: 5000000,
                      documentId: pdfDocId,
                      pageNumber: 2,
                      verbatimQuote:
                        "Section 14.2: Aggregate liability cap shall not exceed $50,000.",
                    },
                    {
                      category: "signature",
                      elementKey: "formation",
                      title: "Execution Date (Blurry Stamp)",
                      summary: "Signed in January 2026.",
                      eventDate: null,
                      amountCents: null,
                      documentId: pdfDocId,
                      pageNumber: 2,
                      verbatimQuote: "Signed [illegible day] Jan 2026.",
                    },
                  ]
                : []),
              {
                category: "payment",
                elementKey: "damages_and_caps",
                title: "Payment Schedule (from guessed page)",
                summary: "Guessed text.",
                eventDate: null,
                amountCents: 9999900,
                documentId: pdfDocId,
                pageNumber: 3,
                verbatimQuote: "Payment schedule of $99,999 due on signing.",
              },
            ],
            elements: [
              {
                elementKey: "formation",
                label: "1. Contract Formation & Governing Terms",
                status: "supported",
                summary: "Executed contract under California law verified.",
                supportingFactIndices: [0],
                missingDetails: [],
              },
            ],
            contradictions: [
              {
                severity: "warning",
                title: "Blank Page (p. 3) & Blurry Signature Date (p. 2)",
                description: hasBlurryWarning
                  ? "Contract.pdf p. 3 is blank, and p. 2 has a blurry signature date line."
                  : "Contract.pdf p. 3 is blank.",
                relatedFactIndices: [0],
              },
            ],
            questions: [
              {
                question: "Please verify the blurry signature day on Contract.pdf p. 2 and supply p. 3.",
                reason: "Ensures exact execution date and full page coverage.",
                relatedFactIndex: 0,
              },
            ],
            legalPlan: {
              executiveThesis:
                "Enforce unpaid balance under California governing law while respecting the $50,000 liability cap and curing the 15-day written notice condition.",
              winningLeverage: [
                "Executed contract signed by /s/ Alice Smith (p. 1).",
                "$15,000 net unpaid ledger balance sits safely within the $50,000 cap (p. 2).",
              ],
              keyVulnerabilities: [
                "Verify blurry signature day on Contract.pdf p. 2 against original before demand.",
              ],
              steps: [
                {
                  priority: "immediate",
                  title: "Issue Formal 15-Day Written Cure Notice",
                  rationale: "Section 8.1 requires 15 days written notice before termination/suit.",
                  actionItems: [
                    "Serve written notice of non-payment with $15,000 invoice breakdown.",
                    "Preserve signed proof of delivery.",
                  ],
                },
                {
                  priority: "pre_litigation",
                  title: "Verify Original Ink Stamp on Page 2 & Prepare Demand",
                  rationale: "Confirm exact execution date before filing complaint.",
                  actionItems: ["Inspect high-res original Contract.pdf p. 2."],
                },
              ],
            },
          };
        }

        const payload = {
          id: "resp_test",
          object: "response",
          output_text: JSON.stringify(jsonOutput),
          output: [
            {
              type: "message",
              role: "assistant",
              content: [
                {
                  type: "output_text",
                  text: JSON.stringify(jsonOutput),
                },
              ],
            },
          ],
        };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    process.env.AI_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "test-openai-key";
    process.env.OPENAI_BASE_URL = baseUrl;
    resetDbConnectionForTests();
  });

  afterEach(async () => {
    delete process.env.OPENAI_BASE_URL;
    delete process.env.OPENAI_API_KEY;
    delete process.env.AI_PROVIDER;
    resetDbConnectionForTests();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("sends PDF and CSV working copies to the AI model, stores AI-parsed pages & unreadablePages, and runs AI legal analysis", async () => {
    const matterId = "matter-ai-test";
    createMatter({
      id: matterId,
      title: "AI Pipeline Matter",
      clientName: "Alice Smith",
      clientEmail: "alice@example.com",
      opposingParty: "Beta LLC",
      opposingAliases: [],
      jurisdiction: "California",
      disputeType: "Contract Dispute",
      clientSummary: "Unpaid invoices.",
      stage: "triage",
      urgency: "normal",
      conflictStatus: "clear",
      engagementAcknowledged: true,
      extractionProvider: "openai",
      isSample: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const p1 = pdf.addPage();
    p1.drawText("Contract Page 1", { x: 50, y: 700, size: 12, font });
    const p2 = pdf.addPage();
    p2.drawText("Artifact scan page 2", { x: 50, y: 700, size: 12, font });
    pdf.addPage(); // Page 3 intentionally blank
    const pdfBuf = Buffer.from(await pdf.save());
    const csvBuf = Buffer.from("Date,Reference,Amount\n2026-02-01,INV-101,$20000.00", "utf8");

    const ws = await processMatterUploads(matterId, [
      { filename: "Contract.pdf", mimeType: "application/pdf", buffer: pdfBuf },
      { filename: "Ledger.csv", mimeType: "text/csv", buffer: csvBuf },
    ]);

    expect(ws).toBeTruthy();
    expect(capturedPdfInputs).toBe(1);
    expect(ws!.matter.extractionProvider).toBe("openai");
    expect(ws!.matter.governingLaw).toBe("California");
    expect(ws!.matter.curePeriodDays).toBe(15);
    expect(ws!.matter.liabilityCapCents).toBe(5000000);

    const pdfDoc = ws!.documents.find((d) => d.filename === "Contract.pdf")!;
    expect(pdfDoc.ingestionStatus).toBe("parsed_ok");
    // Only truly blank Page 3 is marked unreadable; Page 2 with artifacts is recovered & used!
    expect(pdfDoc.unreadablePages).toEqual([3]);
    expect(pdfDoc.statusNote).toContain("p. 2");
    expect(pdfDoc.statusNote).toContain("p. 3");
    expect(pdfDoc.originalPath).toContain(`${path.sep}originals${path.sep}`);
    expect(pdfDoc.storagePath).toContain(`${path.sep}working${path.sep}`);

    // AI-parsed pages persisted for SourceViewer right-hand Text Layer including blurry-line warnings
    const pdfPages = ws!.pagesByDocument[pdfDoc.id];
    expect(pdfPages).toHaveLength(3);
    expect(pdfPages[0].readabilityStatus).toBe("parsed_ok");
    expect(pdfPages[1].readabilityStatus).toBe("partial_artifacts");
    expect(pdfPages[1].uncertainSegments).toHaveLength(1);
    expect(pdfPages[1].uncertainSegments![0].snippet).toContain("[illegible day]");
    expect(pdfPages[2].readabilityStatus).toBe("unreadable");

    // Facts recovered from BOTH Page 1 and artifact Page 2 are verified!
    const verifiedFact = ws!.facts.find((f) => f.title === "California Governing Law Clause");
    expect(verifiedFact?.verificationStatus).toBe("verified_quote");
    const capFact = ws!.facts.find((f) => f.title.includes("Liability Cap"));
    expect(capFact?.verificationStatus).toBe("verified_quote");
    expect(capFact?.anchor?.pageNumber).toBe(2);

    // A quote on the line the scan flagged as blurry is not treated as proof.
    const blurryFact = ws!.facts.find((f) => f.title === "Execution Date (Blurry Stamp)");
    expect(blurryFact?.verificationStatus).toBe("uncertain_scan_quote");
    expect(blurryFact?.anchor?.pageNumber).toBe(2);

    // Text the model returned for a page it called unreadable is a guess: it is
    // never sent to the analysis and can never verify a quote.
    expect(sawGuessedPageText).toBe(false);
    const guessedFact = ws!.facts.find((f) => f.title.includes("guessed page"));
    expect(guessedFact?.verificationStatus).toBe("unverified_inference");

    // AI legal next-steps strategy plan generated and stored
    expect(ws!.matter.legalPlan).toBeTruthy();
    expect(ws!.matter.legalPlan!.executiveThesis).toContain("California governing law");
    expect(ws!.matter.legalPlan!.steps).toHaveLength(2);
    expect(ws!.matter.legalPlan!.steps[0].priority).toBe("immediate");

    // The AI is asked which side the client is on as the last analysis step,
    // and its quote is verified against the scanned ledger.
    expect(rolePrompts).toBe(1);
    expect(ws!.matter.clientRole).toMatchObject({
      role: "plaintiff",
      source: "ai",
      confidence: "high",
      provider: "openai",
    });
    expect(ws!.matter.clientRole!.evidence).toHaveLength(1);
    expect(ws!.matter.clientRole!.evidence[0].documentName).toBe("Ledger.csv");
    expect(ws!.auditEvents.some((e) => e.action === "CLIENT_ROLE_DETECTED")).toBe(true);

    // Re-running replaces an AI answer...
    await reanalyzeMatter(matterId);
    expect(rolePrompts).toBe(2);

    // ...but never a side a person set by hand.
    setClientRoleAssessment(matterId, {
      role: "defendant",
      source: "user",
      confidence: "high",
      rationale: "Set by the attorney.",
      evidence: [],
      decidedAt: new Date().toISOString(),
    });
    await reanalyzeMatter(matterId);
    expect(rolePrompts).toBe(2);
    expect(getMatter(matterId)!.clientRole).toMatchObject({ role: "defendant", source: "user" });
  });

  it("without an AI key, still fills in the client's side from the intake account", async () => {
    process.env.AI_PROVIDER = "deterministic";
    const matterId = "matter-no-ai";
    createMatter({
      id: matterId,
      title: "No AI Matter",
      clientName: "Northgate",
      clientEmail: "n@example.com",
      opposingParty: "Pacific Harbor",
      opposingAliases: [],
      jurisdiction: "Washington",
      disputeType: "Construction",
      clientSummary: "Pacific Harbor served a Notice of Default claiming $85,000 in back-charges. We never signed the revised schedule.",
      stage: "triage",
      urgency: "normal",
      conflictStatus: "clear",
      engagementAcknowledged: true,
      extractionProvider: "deterministic",
      isSample: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const ws = await processMatterUploads(matterId, [
      { filename: "Notice.txt", mimeType: "text/plain", buffer: Buffer.from("Notice of Default", "utf8") },
    ]);
    expect(rolePrompts).toBe(0);
    expect(ws!.matter.clientRole).toMatchObject({ role: "defendant", source: "rules" });
  });

  it("retries transient 503 server errors and exposes only vague messages when retries exhaust", async () => {
    process.env.AI_MAX_RETRIES = "1";
    process.env.AI_RETRY_BASE_DELAY_MS = "10";
    process.env.AI_RETRY_MAX_DELAY_MS = "10";

    // Override server handler to always return HTTP 503 so retries exhaust cleanly
    server.removeAllListeners("request");
    let requestHits = 0;
    server.on("request", (_req, res) => {
      requestHits++;
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "upstream 503 congestion secret trace" } }));
    });

    const matterId = "matter-fail-test";
    createMatter({
      id: matterId,
      title: "Exhausted Retry Matter",
      clientName: "Alice Smith",
      clientEmail: "alice@example.com",
      opposingParty: "Beta LLC",
      opposingAliases: [],
      jurisdiction: "California",
      disputeType: "Contract Dispute",
      clientSummary: "Unpaid invoices.",
      stage: "triage",
      urgency: "normal",
      conflictStatus: "clear",
      engagementAcknowledged: true,
      extractionProvider: "openai",
      isSample: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const ws = await processMatterUploads(matterId, [
      { filename: "Contract.txt", mimeType: "text/plain", buffer: Buffer.from("Sample contract", "utf8") },
    ]);

    expect(ws).toBeTruthy();
    // 1 initial attempt + 1 retry = 2 total hits
    expect(requestHits).toBe(2);
    expect(ws!.documents[0].ingestionStatus).toBe("ai_scan_failed");
    expect(ws!.documents[0].statusNote).toBe("Unable to finish processing this document right now.");
    expect(ws!.contradictions[0].title).toBe("Task Could Not Be Completed");
    expect(ws!.contradictions[0].description).not.toMatch(/503|retry|congestion|trace/i);

    delete process.env.AI_MAX_RETRIES;
    delete process.env.AI_RETRY_BASE_DELAY_MS;
    delete process.env.AI_RETRY_MAX_DELAY_MS;
  });
});
