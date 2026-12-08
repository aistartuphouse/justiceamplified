# Justice Amplified

**Contract Dispute Pilot Workspace** — an AI-assisted legal intake, source-linked evidence mapping, and attorney verification workspace built with Next.js and local SQLite storage.

Every extracted fact, timeline entry, dispute element, and figure is linked directly back to its original uploaded file and page, with immutable local evidence preservation and matter-scoped access control.

---

## Core Capabilities

- **Evidence-First Intake & Preservation**
  - Guided intake wizard (`src/components/intake/IntakeWizard.tsx`) supporting single files and full folder trees (preserving `relativePath`).
  - SHA-256 content hashing and duplicate detection per matter (`src/lib/pipeline/ingest.ts`).
  - Untouched original files are archived locally under `DATA_DIR/originals/<matterId>/`, while AI processing reads isolated working copies in `DATA_DIR/working/<matterId>/`.
- **Multi-Provider AI Document Pipeline**
  - Supports **Google Gemini** (`@google/genai`), **OpenAI** (`openai`), **Anthropic** (`@anthropic-ai/sdk`), or zero-key **deterministic** mode (`AI_PROVIDER=auto` in `src/lib/domain/runtime-config.ts`).
  - Handles PDFs, images, `.docx`, `.eml`, `.csv`, and plain-text documents (`src/lib/pipeline/extractor.ts`).
  - Runs bounded-concurrency, retry-aware extraction (`src/lib/pipeline/ai-throttle.ts`), builds dispute elements, flags contradictions, generates client clarification questions, and detects whether the client is the plaintiff or defendant (`src/lib/pipeline/client-role.ts`).
  - Preserves prior attorney review decisions across re-analysis runs (`src/lib/pipeline/rerun-safety.ts`).
- **Attorney Verification Workspace & Source Viewer**
  - Structured review of extracted facts, contradiction alerts, dispute elements, clarification Q&A, and pilot stage timings (`src/components/workspace/AttorneyWorkspace.tsx`).
  - Side-by-side document & page inspector (`src/components/workspace/SourceViewer.tsx`).
  - Redacts attorney-only strategy notes when matters are viewed or exported by client accounts (`redactMatterForUser`).
- **Courtroom Binder & Intake Packet PDF Exports**
  - Generates downloadable **Intake Packet** (`?type=intake`) and **Courtroom / Small-Claims Binder** (`?type=binder`) PDFs (`src/lib/export/court-packets.ts`, `src/app/api/matters/[id]/export/route.ts`).
- **Local Authentication & Matter Isolation**
  - Salted `scrypt` password hashing, SHA-256 hashed HTTP-only session cookies, per-IP rate limiting (`auth_rate_limits`), temporary account lockouts after repeated failed logins, and security audit logging (`src/lib/auth/auth.ts`, `src/lib/auth/api-guard.ts`).
  - Public self-registration (`/api/auth/register`) creates `client` accounts only; attorney and staff accounts are provisioned directly in the database (or seeded in non-production when `ENABLE_DEMO_USERS=true`).

---

## Tech Stack

- **Framework:** Next.js 16 (App Router, Turbopack), React 19, TypeScript
- **Styling:** Tailwind CSS v4, Lucide icons
- **Database:** Local SQLite via Node.js built-in `node:sqlite` (`DatabaseSync`)
- **Document & PDF Processing:** `pdfjs-dist`, `pdf-lib`, `mammoth`
- **AI SDKs:** `@google/genai`, `openai`, `@anthropic-ai/sdk`
- **Testing:** Vitest (unit tests), Playwright (end-to-end tests)

---

## Prerequisites

- **Node.js 22.5+** (tested on Node.js 24; required for the built-in `node:sqlite` module)
- **npm**

---

## Getting Started

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Configure environment variables:**
   Copy `.env.example` to `.env.local` (or `.env`) and customize as needed:
   ```bash
   cp .env.example .env.local
   ```
   Out of the box, the app runs without any AI API keys in deterministic mode. To enable live AI scanning and analysis, add at least one provider key (`GEMINI_API_KEY`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY`).

3. **Start the development server:**
   ```bash
   npm run dev
   ```
   Open [http://localhost:3000](http://localhost:3000).
   - `/` — JusticeAmplified.com marketing landing page
   - `/start` — 10-step guided case intake funnel (supports file uploads + real account creation/sign-in)
   - `/login` — Sign in or create a client account
   - `/portal` — Authenticated workspace (client dashboard, intake wizard, attorney verification workspace, source viewer, and admin oversight console; unauthenticated requests redirect to `/login`)
   - `/attorney` — Attorney Pro dashboard preview (with direct link to sign in / open live workspace)
   - `/admin` — Admin console preview (with direct link to sign in / open live console)

---

## Environment Variables

All configuration is read on the server (see `.env.example` and `src/lib/domain/runtime-config.ts`):

| Variable | Default | Description |
| --- | --- | --- |
| `AI_PROVIDER` | `auto` | Provider selection: `auto` \| `gemini` \| `openai` \| `anthropic` \| `deterministic` |
| `GEMINI_API_KEY` | — | Google Gemini API key |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Gemini model ID |
| `GEMINI_THINKING_LEVEL` | `medium` | `minimal` \| `low` \| `medium` \| `high` |
| `OPENAI_API_KEY` | — | OpenAI API key |
| `OPENAI_MODEL` | `gpt-4.1-mini` | OpenAI model ID |
| `OPENAI_REASONING_EFFORT` | — | Reasoning effort for reasoning models (`none` \| `minimal` \| `low` \| `medium` \| `high` \| `xhigh` \| `max`) |
| `ANTHROPIC_API_KEY` | — | Anthropic API key |
| `ANTHROPIC_MODEL` | `claude-opus-5-5` | Anthropic model ID |
| `ANTHROPIC_EFFORT` | `medium` | `low` \| `medium` \| `high` \| `xhigh` \| `max` |
| `AI_MAX_CONCURRENT_REQUESTS` | `5` | Max concurrent AI scan requests across uploads |
| `AI_MIN_REQUEST_INTERVAL_MS` | `0` | Optional minimum delay between request starts |
| `AI_MAX_RETRIES` | `4` | Per-task retries on transient errors |
| `AI_RETRY_BASE_DELAY_MS` | `1500` | Initial retry backoff (ms) |
| `AI_RETRY_MAX_DELAY_MS` | `15000` | Maximum retry backoff (ms) |
| `UPLOAD_MAX_FILES` | `500` | Max files per upload request |
| `UPLOAD_MAX_FILE_MB` | `50` | Max size per uploaded file (MB) |
| `UPLOAD_MAX_TOTAL_MB` | `300` | Max total upload payload size per request (MB) |
| `DATA_DIR` | `./data` | Local directory for SQLite DB and archived evidence files |
| `JA_DB_PATH` | `<DATA_DIR>/justice-amplified.db` | Optional override for the SQLite database file path |
| `ENABLE_DEMO_USERS` | `false` | Set to `true` outside `NODE_ENV=production` to allow seeding demo users |

---

## Local Data Storage Layout

All user data, case records, and uploaded evidence stay on local disk under `DATA_DIR` (defaults to `./data`):

```text
data/
├── justice-amplified.db       # SQLite database (WAL mode, foreign keys enabled)
├── originals/<matterId>/      # Immutable archived copies of uploaded files
└── working/<matterId>/        # Isolated working copies read during AI extraction
```

---

## Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Start Next.js development server |
| `npm run build` | Build production bundle (`next build`) |
| `npm run start` | Start production server (`next start`) |
| `npm run typecheck` | Run TypeScript type checking (`tsc --noEmit`) |
| `npm test` | Run Vitest unit test suite (`vitest run`) |
| `npm run test:e2e` | Run Playwright end-to-end tests (`playwright test`) against a built app and local mock AI server |

---

## Project Structure

```text
src/
├── app/
│   ├── api/
│   │   ├── auth/              # login, logout, register, me (profile/settings)
│   │   ├── matters/           # matter CRUD, uploads, documents, facts, questions, contradictions, client-role, export
│   │   ├── samples/           # sample matter generator endpoint
│   │   └── security/          # attorney/staff security audit log endpoint
│   ├── login/                 # authentication page
│   └── page.tsx               # authenticated workspace entry
├── components/
│   ├── auth/                  # sign-in & client registration UI
│   ├── dashboard/             # case queue & triage dashboard
│   ├── intake/                # file/folder upload & intake wizard
│   ├── metrics/               # pilot timing & trust metrics view
│   ├── settings/              # account profile, avatar & preference modal
│   └── workspace/             # attorney review workspace, client role panel & source viewer
└── lib/
    ├── auth/                  # session auth, scrypt hashing, rate limiting & API guards
    ├── domain/                # SQLite schema & queries, types, validation & runtime config
    ├── export/                # intake packet & courtroom binder PDF generation
    ├── pipeline/              # file ingestion, AI extraction, throttling, provenance & re-run safety
    └── samples/               # sample contract-dispute cases
tests/
├── unit/                      # Vitest unit & integration tests
└── e2e/                       # Playwright workflow specs & mock OpenAI server setup
```
