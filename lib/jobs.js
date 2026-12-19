// Finished jobs are kept for up to an hour so the client can collect the result.
const RETENTION_MS = 60 * 60 * 1000;

/**
 * Where jobs live between the call that starts them and the one that collects them. Hosts that
 * keep results somewhere else, such as a database, can pass their own.
 *
 * @typedef {object} JobStore
 * @property {(label: string, fn: () => unknown) => Job} start Starts fn in the background.
 * @property {(id: string) => Job | undefined | Promise<Job | undefined>} get The job, or undefined
 *   when the store does not have it. A job lost before it finished can be returned as finished,
 *   with an `error` that says so.
 * @property {(job: Job) => void | Promise<void>} [handOver] Called, and awaited, before a tool call
 *   returns the job's ID instead of its result. Only these jobs can be collected later.
 * @property {string} [retention] A sentence for the client on how long results are kept, shown when
 *   a job is unknown.
 *
 * @typedef {object} Job
 * @property {string} id
 * @property {string} label
 * @property {number} startedAt
 * @property {number} [finishedAt] Unset while it runs.
 * @property {unknown} [result]
 * @property {unknown} [error]
 * @property {Promise<void>} promise Settles when the job ends; it never rejects.
 */

/**
 * Creates a job registry in memory. Give each user (each API key holder) their own store
 * and share it across that user's requests: MCP 2026-07-28 is stateless, so a
 * server instance may serve a single request while its jobs keep running.
 *
 * @returns {JobStore}
 */
export function createJobStore() {
  const jobs = new Map();

  function prune() {
    const cutoff = Date.now() - RETENTION_MS;
    for (const [id, job] of jobs) {
      if (job.finishedAt && job.finishedAt < cutoff) jobs.delete(id);
    }
  }

  return {
    retention:
      'Results stay in the memory of the MCP server for up to an hour after the job finishes, and ' +
      'less if the server restarts or is unloaded.',

    /** Starts fn in the background and tracks it under a short ID. */
    start(label, fn) {
      prune();
      const job = {
        id: `job_${crypto.randomUUID().slice(0, 8)}`,
        label,
        startedAt: Date.now(),
        finishedAt: undefined,
        result: undefined,
        error: undefined,
      };
      job.promise = Promise.resolve()
        .then(fn)
        .then(
          (result) => {
            job.result = result;
          },
          (error) => {
            job.error = error;
          },
        )
        .finally(() => {
          job.finishedAt = Date.now();
        });
      jobs.set(job.id, job);
      return job;
    },

    get(id) {
      prune();
      return jobs.get(id);
    },
  };
}

/** Resolves true when the job finished within ms, false otherwise. ms <= 0 waits indefinitely. */
export async function waitForJob(job, ms) {
  if (job.finishedAt) return true;
  if (ms <= 0) {
    await job.promise;
    return true;
  }
  let timer;
  const timeout = new Promise((r) => {
    timer = setTimeout(() => r(false), ms);
  });
  const done = job.promise.then(() => true);
  try {
    return await Promise.race([done, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function elapsedSeconds(job) {
  return Math.round(((job.finishedAt || Date.now()) - job.startedAt) / 1000);
}
