import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PointNodeRef } from "@voxelkloud/core";
import { LasDecodePool } from "./decode-pool.js";
import { serveLasDecode } from "./decode-worker.js";
import { createLasDecodePlan } from "./decode.js";
import { lasLayout } from "./attributes.js";

type Listener = (event: { data: unknown }) => void;

/** A `Worker` running the real worker half, with structured clones between. */
class FakeWorker {
  static all: FakeWorker[] = [];
  static bootable = true;
  /** Requests posted and not yet handled, so a test can hold a worker busy. */
  readonly inbox: unknown[] = [];
  terminated = false;
  private readonly page = new Map<string, Listener[]>();
  private inside: Listener = () => undefined;

  constructor() {
    FakeWorker.all.push(this);
    serveLasDecode<string, undefined>(
      async () => {
        if (!FakeWorker.bootable) throw new Error("no wasm here");
        return (payload) => ({ records: payload });
      },
      {
        addEventListener: (_type, listener) => { this.inside = listener; },
        postMessage: (message) => {
          if (!this.terminated) this.emit("message", { data: structuredClone(message) });
        },
      },
    );
  }
  addEventListener(type: string, listener: Listener): void {
    this.page.set(type, [...(this.page.get(type) ?? []), listener]);
  }
  emit(type: string, event: { data: unknown }): void {
    for (const l of this.page.get(type) ?? []) l(event);
  }
  postMessage(message: { kind: string }): void {
    const copy = structuredClone(message);
    if (copy.kind === "init") this.inside({ data: copy });
    else this.inbox.push(copy);
  }
  /** Handle the oldest request. */
  step(): void {
    this.inside({ data: this.inbox.shift() });
  }
  terminate(): void {
    this.terminated = true;
  }
}

const SIZE = 36; // LAS point format 7
const POINTS = 1024;

function makePool(workers: number) {
  const plan = createLasDecodePlan(
    lasLayout({
      format: 7,
      pointSize: SIZE,
      bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    }),
    { scale: [1, 1, 1], offset: [0, 0, 0], cloudOrigin: [0, 0, 0] },
  );
  const pool = new LasDecodePool<string, undefined>({
    spawn: () => new FakeWorker() as unknown as Worker,
    plan,
    setup: "",
    workers,
  });
  return { plan, pool };
}

/** A node whose every colour channel holds `value`. */
function job(index: number, value: number, signal?: AbortSignal) {
  const payload = new Uint8Array(SIZE * POINTS);
  const view = new DataView(payload.buffer);
  for (let i = 0; i < POINTS; i++) {
    for (let c = 0; c < 3; c++) view.setUint16(i * SIZE + 30 + 2 * c, value, true);
  }
  const node: PointNodeRef = {
    index, name: String(index), numPoints: POINTS,
    minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1,
  };
  return { payload, node, computeBounds: false, job: undefined, signal };
}

const posted = (): number =>
  FakeWorker.all.reduce((n, w) => n + w.inbox.length, 0);

/** Let every worker run until nothing is left to do. */
async function drain(): Promise<void> {
  while (posted() > 0) {
    for (const w of FakeWorker.all) if (w.inbox.length > 0) w.step();
    await Promise.resolve();
  }
}

beforeEach(() => {
  FakeWorker.all = [];
  FakeWorker.bootable = true;
  vi.stubGlobal("Worker", FakeWorker);
});
afterEach(() => vi.unstubAllGlobals());

describe("LasDecodePool", () => {
  it("narrows colour with ONE scale, however many workers decode", async () => {
    const { pool, plan } = makePool(4);
    await vi.waitFor(() => expect(pool.size).toBe(4));
    // The first node peaks at 1000, the rest at half that. A worker settling on
    // its own would stretch 500 to full brightness.
    const all = [job(0, 1000), ...[1, 2, 3, 4, 5].map((i) => job(i, 500))].map((j) =>
      pool.decode(j),
    );
    expect(posted()).toBe(1); // the pilot, alone
    await drain();
    const reds = (await Promise.all(all)).map((d) => d.colors!.array[0]);
    expect(reds).toEqual([255, 128, 128, 128, 128, 128]);
    expect(plan.color!.shiftResolved).toBe(true);
  });

  it("drops an aborted node before it reaches a worker", async () => {
    const { pool, plan } = makePool(1);
    plan.color!.shiftResolved = true;
    await vi.waitFor(() => expect(pool.size).toBe(1));
    const c = new AbortController();
    const kept = [pool.decode(job(0, 1)), pool.decode(job(1, 1))];
    const stale = pool.decode(job(2, 1, c.signal));
    const wanted = pool.decode(job(3, 1));
    expect(posted()).toBe(2);
    c.abort();
    await expect(stale).rejects.toMatchObject({ name: "AbortError" });
    const seen: number[] = [];
    while (posted() > 0) {
      seen.push((FakeWorker.all[0]!.inbox[0] as { node: PointNodeRef }).node.index);
      FakeWorker.all[0]!.step();
    }
    expect(seen).toEqual([0, 1, 3]);
    await Promise.all([...kept, wanted]);
  });

  it("dispose rejects everything pending", async () => {
    const { pool, plan } = makePool(1);
    plan.color!.shiftResolved = true;
    await vi.waitFor(() => expect(pool.size).toBe(1));
    const all = Promise.allSettled([0, 1, 2].map((i) => pool.decode(job(i, 1))));
    pool.dispose();
    for (const r of await all) {
      expect(r).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
    }
    expect(FakeWorker.all[0]!.terminated).toBe(true);
  });

  it("dispose terminates workers that are still booting", async () => {
    const { pool } = makePool(3);
    pool.dispose();
    await new Promise((r) => setTimeout(r, 0));
    expect(pool.size).toBe(0);
    expect(FakeWorker.all.map((w) => w.terminated)).toEqual([true, true, true]);
  });

  it("a worker that dies fails its own jobs and leaves the rest running", async () => {
    const { pool, plan } = makePool(2);
    plan.color!.shiftResolved = true;
    await vi.waitFor(() => expect(pool.size).toBe(2));
    const a = pool.decode(job(0, 1));
    const b = pool.decode(job(1, 1));
    FakeWorker.all[0]!.emit("error", { data: undefined });
    await expect(a).rejects.toThrow(/died/);
    await drain();
    expect((await b).numPoints).toBe(POINTS);
    expect(pool.size).toBe(1);
  });

  it("reports size 0 when no worker can start", async () => {
    FakeWorker.bootable = false;
    const { pool } = makePool(2);
    await vi.waitFor(() =>
      expect(FakeWorker.all.every((w) => w.terminated)).toBe(true),
    );
    expect(pool.size).toBe(0);
  });
});
