// Decoding LAS records off the main thread: the page's half.
//
// Shared because COPC and EPT need the same thing for the same reason. Their
// laszip decode is a synchronous wasm call of tens to hundreds of
// milliseconds a node, and a burst of arrivals lands several of those in one
// frame. What differs between the two — how a payload becomes raw records — is
// the worker's business (`serveLasDecode`); everything about running a set of
// workers is here.
//
// A POOL AND NOT A WORKER PER NODE: each worker instantiates wasm before it can
// decode anything, and paying that per node would cost more than the decode.
//
// THE POOL IS PER READER, not global: a worker is set up for one file's record
// layout, so a view with two layers gets two pools.

import { VoxelkloudError } from "@voxelkloud/core";
import type { DecodedPointData, PointNodeRef } from "@voxelkloud/core";
import type { LasDecodePlan } from "./decode.js";
import type {
  ColorNarrowing,
  LasDecodeMessage,
  LasDecodeRequest,
  LasInitRequest,
} from "./decode-worker.js";

/**
 * Jobs handed to one worker at a time.
 *
 * Two: one running and one behind it, so a worker never idles for a round trip
 * to the page. The rest wait HERE, where an abort can still remove them. Posted
 * jobs cannot be recalled, and a camera that moves while forty nodes sit in
 * worker queues would wait for all forty before the first visible one.
 */
const MAX_JOBS_PER_WORKER = 2;

/** Four is a ceiling; `- 1` leaves the main thread a core to draw with. */
function defaultWorkerCount(): number {
  const cores = globalThis.navigator?.hardwareConcurrency ?? 4;
  return Math.max(1, Math.min(4, cores - 1));
}

/** Whether a decode can run off the main thread in this environment. */
export function decodeWorkersAvailable(): boolean {
  return typeof Worker !== "undefined";
}

export interface LasDecodePoolOptions<S> {
  /**
   * Start one worker. A callback, because `new Worker(new URL("./x.js",
   * import.meta.url))` must appear literally in the package that ships the
   * worker for a bundler to emit it.
   */
  readonly spawn: () => Worker;
  /** Shared with inline decoding, so both narrow colour the same way. */
  readonly plan: LasDecodePlan;
  /** What the worker's `init` receives. Structured-cloned. */
  readonly setup: S;
  /** Overrides the default of `min(4, hardwareConcurrency - 1)`. */
  readonly workers?: number;
}

export interface LasDecodeJob<J> {
  /** The node's compressed payload. TRANSFERRED when it owns its buffer. */
  readonly payload: Uint8Array;
  readonly node: PointNodeRef;
  readonly computeBounds: boolean;
  /** What the worker's `records` receives beside the payload. */
  readonly job: J;
  readonly signal?: AbortSignal | undefined;
}

interface Job<J> {
  readonly id: number;
  readonly spec: LasDecodeJob<J>;
  readonly settle: (outcome: DecodedPointData | { readonly error: unknown }) => void;
}

interface Entry<J> {
  readonly worker: Worker;
  readonly jobs: Map<number, Job<J>>;
}

/**
 * A pool of decode workers that degrades to nothing.
 *
 * A worker can fail to start for reasons the library cannot see or fix — a
 * bundler that emitted no chunk, a Content Security Policy with no
 * `worker-src` — and none of them should turn a slow viewer into an empty one.
 * So a pool with no worker reports `size` 0, for ever if need be, and the
 * caller decodes inline.
 */
export class LasDecodePool<S = unknown, J = unknown> {
  private readonly entries = new Set<Entry<J>>();
  private readonly booting = new Set<Worker>();
  private queue: Job<J>[] = [];
  private nextId = 1;
  private disposed = false;

  constructor(private readonly options: LasDecodePoolOptions<S>) {
    if (!decodeWorkersAvailable()) return;
    const count = options.workers ?? defaultWorkerCount();
    for (let i = 0; i < count; i++) this.boot();
  }

  /** Workers ready to decode. Zero means the caller should decode inline. */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Each worker joins the moment IT is ready. Waiting for the slowest would
   * keep decoding on the main thread through exactly the first seconds, when
   * there is the most to decode.
   */
  private boot(): void {
    let worker: Worker;
    try {
      worker = this.options.spawn();
    } catch {
      return;
    }
    this.booting.add(worker);
    let entry: Entry<J> | undefined;

    const fail = (): void => {
      this.booting.delete(worker);
      worker.terminate();
      if (entry !== undefined) this.lose(entry);
    };
    worker.addEventListener("message", (event: MessageEvent<LasDecodeMessage>) => {
      const message = event.data;
      if (message.kind === "ready") {
        if (this.disposed || entry !== undefined) return;
        this.booting.delete(worker);
        entry = { worker, jobs: new Map() };
        this.entries.add(entry);
        this.pump();
      } else if (message.id === undefined) {
        // The init failed, so this worker will never decode anything.
        fail();
      } else if (entry !== undefined) {
        this.finish(entry, message.id, message);
      }
    });
    // A worker that cannot load reports here and nowhere else.
    worker.addEventListener("error", fail);

    const init: LasInitRequest<S> = {
      kind: "init",
      plan: this.options.plan,
      setup: this.options.setup,
    };
    try {
      worker.postMessage(init);
    } catch {
      fail();
    }
  }

  private finish(
    entry: Entry<J>,
    id: number,
    message: Exclude<LasDecodeMessage, { kind: "ready" }>,
  ): void {
    const job = entry.jobs.get(id);
    entry.jobs.delete(id);
    if (message.kind === "done") {
      const color = this.options.plan.color;
      if (color !== undefined && !color.shiftResolved && message.color !== undefined) {
        Object.assign(color, message.color);
      }
      job?.settle(message.data);
    } else {
      job?.settle({
        error: new VoxelkloudError("unsupported-point-data", message.message),
      });
    }
    this.pump();
  }

  /** A worker died: fail what it held, and what nobody is left to run. */
  private lose(entry: Entry<J>): void {
    if (!this.entries.delete(entry)) return;
    const orphans = [...entry.jobs.values()];
    if (this.entries.size === 0) {
      orphans.push(...this.queue);
      this.queue = [];
    }
    for (const job of orphans) {
      job.settle({ error: new Error("A point decode worker died.") });
    }
    this.pump();
  }

  /**
   * Hand queued jobs to workers with room, least busy first.
   *
   * WHILE THE COLOUR NARROWING IS UNSETTLED, ONE NODE AT A TIME. The plan picks
   * one scale for the whole cloud from the first representative node, and every
   * worker has its own copy of the plan. Let four of them start at once and
   * each settles from a different node, so neighbouring nodes come out at
   * different brightness. The first answer is adopted here and travels with
   * every later request.
   */
  private pump(): void {
    while (this.queue.length > 0) {
      let best: Entry<J> | undefined;
      let running = 0;
      for (const entry of this.entries) {
        running += entry.jobs.size;
        if (best === undefined || entry.jobs.size < best.jobs.size) best = entry;
      }
      if (best === undefined || best.jobs.size >= MAX_JOBS_PER_WORKER) return;
      const color = this.options.plan.color;
      if (color !== undefined && !color.shiftResolved && running > 0) return;
      this.post(best, this.queue.shift()!, color);
    }
  }

  private post(entry: Entry<J>, job: Job<J>, color: LasDecodePlan["color"]): void {
    const { payload, node, computeBounds } = job.spec;
    // Handing over the buffer of a view into something bigger would detach the
    // neighbours too, so only a payload that IS its buffer is transferred bare.
    const whole = payload.byteLength === payload.buffer.byteLength;
    const buffer = (whole ? payload : payload.slice()).buffer as ArrayBuffer;
    const narrowing: ColorNarrowing | undefined =
      color === undefined
        ? undefined
        : { shift: color.shift, scale: color.scale, shiftResolved: color.shiftResolved };
    const request: LasDecodeRequest<J> = {
      kind: "decode",
      id: job.id,
      payload: buffer,
      // Named one by one: a tree node is cyclic through `parent`, and cloning
      // it would drag the whole octree across.
      node: {
        index: node.index,
        name: node.name,
        numPoints: node.numPoints,
        minX: node.minX,
        minY: node.minY,
        minZ: node.minZ,
        maxX: node.maxX,
        maxY: node.maxY,
        maxZ: node.maxZ,
      },
      computeBounds,
      color: narrowing,
      job: job.spec.job,
    };
    entry.jobs.set(job.id, job);
    try {
      entry.worker.postMessage(request, [buffer]);
    } catch (error) {
      entry.jobs.delete(job.id);
      job.settle({ error });
    }
  }

  /**
   * Decode one node. Only call it while {@link size} is above zero.
   *
   * An abort rejects at once. A job still queued is dropped without costing
   * anything; one already posted runs to the end and its result is discarded,
   * because a synchronous wasm call cannot be interrupted.
   */
  decode(spec: LasDecodeJob<J>): Promise<DecodedPointData> {
    const signal = spec.signal;
    if (this.disposed) return Promise.reject(abortError());
    if (signal?.aborted) return Promise.reject(signal.reason ?? abortError());
    if (this.entries.size === 0) {
      return Promise.reject(new Error("No point decode worker is available."));
    }
    return new Promise<DecodedPointData>((resolve, reject) => {
      const id = this.nextId++;
      const onAbort = (): void => {
        const at = this.queue.indexOf(job);
        if (at >= 0) this.queue.splice(at, 1);
        reject(signal!.reason ?? abortError());
      };
      const job: Job<J> = {
        id,
        spec,
        settle: (outcome) => {
          signal?.removeEventListener("abort", onAbort);
          if ("error" in outcome) reject(outcome.error);
          else resolve(outcome);
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(job);
      this.pump();
    });
  }

  /** Stop every worker, booting ones included, and reject what is pending. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const pending = [...this.queue];
    this.queue = [];
    for (const worker of this.booting) worker.terminate();
    this.booting.clear();
    for (const entry of this.entries) {
      entry.worker.terminate();
      pending.push(...entry.jobs.values());
    }
    this.entries.clear();
    for (const job of pending) job.settle({ error: abortError() });
  }
}

function abortError(): DOMException {
  return new DOMException("The node read was aborted.", "AbortError");
}
