/**
 * In-memory registry of background AI analysis runs, one queue per matter.
 *
 * Runs for the same matter execute one after another (never overlapping), so
 * adding files while a scan is in progress queues a follow-up run instead of
 * racing the current one. State lives on globalThis so Next.js hot reloads
 * keep a single registry. If the server restarts mid-run, the registry is
 * empty again: the case simply shows as not running and "Re-Run AI" resumes
 * any documents still marked pending.
 */

export interface AnalysisJobStatus {
  running: true;
  phase: string;
  startedAt: string;
  queuedRuns: number;
}

interface MatterJobState {
  phase: string;
  startedAt: string;
  pending: number;
  tail: Promise<void>;
}

const globalForJobs = globalThis as unknown as {
  __jaAnalysisJobs?: Map<string, MatterJobState>;
};

function jobs(): Map<string, MatterJobState> {
  if (!globalForJobs.__jaAnalysisJobs) {
    globalForJobs.__jaAnalysisJobs = new Map();
  }
  return globalForJobs.__jaAnalysisJobs;
}

export type SetAnalysisPhase = (phase: string) => void;

/**
 * Queue an analysis run for a matter. Returns a promise that settles when
 * this run finishes; it never rejects (errors are the caller's `run` to handle).
 */
export function enqueueMatterAnalysis(
  matterId: string,
  run: (setPhase: SetAnalysisPhase) => Promise<unknown>
): Promise<void> {
  const map = jobs();
  let state = map.get(matterId);
  if (!state) {
    state = {
      phase: "Queued for AI analysis",
      startedAt: new Date().toISOString(),
      pending: 0,
      tail: Promise.resolve(),
    };
    map.set(matterId, state);
  }
  const s = state;
  s.pending++;

  const task = s.tail.then(async () => {
    s.phase = "Starting AI analysis";
    try {
      await run((phase) => {
        s.phase = phase;
      });
    } catch (err) {
      console.error(`[analysis-jobs] Run for matter ${matterId} failed:`, err);
    } finally {
      s.pending--;
      if (s.pending === 0 && map.get(matterId) === s) map.delete(matterId);
    }
  });
  s.tail = task;
  return task;
}

export function getMatterAnalysisStatus(
  matterId: string
): AnalysisJobStatus | undefined {
  const s = jobs().get(matterId);
  if (!s) return undefined;
  return {
    running: true,
    phase: s.phase,
    startedAt: s.startedAt,
    queuedRuns: Math.max(0, s.pending - 1),
  };
}
