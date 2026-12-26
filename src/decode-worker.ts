// Decoding LAS records off the main thread: the worker's half, and the messages
// the two halves exchange.
//
// WHAT CROSSES BACK is a finished `DecodedPointData`, one typed array per
// attribute, TRANSFERRED rather than copied. The record walk happens here too
// and not just the decompression: its output is what we want to transfer.

import type { DecodedPointData, PointNodeRef } from "@voxelkloud/core";
import { decodeLasRecords } from "./decode.js";
import type { LasDecodePlan } from "./decode.js";

/** How 16-bit colour becomes bytes; the settled part of `LasDecodePlan.color`. */
export interface ColorNarrowing {
  readonly shift: 0 | 8;
  readonly scale: number;
  readonly shiftResolved: boolean;
}

/** Sent once per worker, before any decode. */
export interface LasInitRequest<S> {
  readonly kind: "init";
  readonly plan: LasDecodePlan;
  readonly setup: S;
}

export interface LasDecodeRequest<J> {
  readonly kind: "decode";
  readonly id: number;
  readonly payload: ArrayBuffer;
  readonly node: PointNodeRef;
  readonly computeBounds: boolean;
  /** The page's narrowing. Overrides this worker's own copy. */
  readonly color: ColorNarrowing | undefined;
  readonly job: J;
}

export type LasDecodeMessage =
  | { readonly kind: "ready" }
  | {
      readonly kind: "done";
      readonly id: number;
      readonly data: DecodedPointData;
      readonly color: ColorNarrowing | undefined;
    }
  | {
      readonly kind: "error";
      /** Absent when the init failed, which has no request to blame. */
      readonly id: number | undefined;
      readonly message: string;
    };

/** Raw records, and how many of them count when the driver dropped some. */
export interface LasRecords {
  readonly records: Uint8Array;
  readonly numPoints?: number;
}

/** Turns one node's payload into raw records. SYNCHRONOUS. */
export type LasRecordSource<J> = (
  payload: Uint8Array,
  node: PointNodeRef,
  job: J,
  plan: LasDecodePlan,
) => LasRecords;

/** The two members of a worker's global scope this needs. */
export interface LasDecodeScope {
  addEventListener(
    type: "message",
    listener: (event: { readonly data: unknown }) => void,
  ): void;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

/**
 * Answer a `LasDecodePool` from inside a worker. A driver's worker file is one
 * call to this:
 *
 * ```ts
 * serveLasDecode<Setup, Job>(async (setup) => {
 *   await initCodec();
 *   return (payload, node, job) => ({ records: decompress(payload) });
 * });
 * ```
 */
export function serveLasDecode<S, J>(
  init: (setup: S) => Promise<LasRecordSource<J>>,
  scope: LasDecodeScope = globalThis as unknown as LasDecodeScope,
): void {
  let source: LasRecordSource<J> | undefined;
  let plan: LasDecodePlan | undefined;
  const send = (message: LasDecodeMessage, transfer?: Transferable[]): void =>
    scope.postMessage(message, transfer);
  // Named by id, because a throw would surface on the page as an `error` event
  // with no request attached, and one bad node would fail all its neighbours.
  const fail = (id: number | undefined, error: unknown): void =>
    send({
      kind: "error",
      id,
      message: error instanceof Error ? error.message : String(error),
    });

  scope.addEventListener("message", (event) => {
    const request = event.data as LasInitRequest<S> | LasDecodeRequest<J>;
    if (request.kind === "init") {
      plan = request.plan;
      init(request.setup).then(
        (ready) => {
          source = ready;
          send({ kind: "ready" });
        },
        (error: unknown) => fail(undefined, error),
      );
      return;
    }
    if (source === undefined || plan === undefined) {
      fail(request.id, new Error("This decode worker was never initialised."));
      return;
    }
    try {
      if (plan.color !== undefined && request.color !== undefined) {
        Object.assign(plan.color, request.color);
      }
      const { records, numPoints } = source(
        new Uint8Array(request.payload),
        request.node,
        request.job,
        plan,
      );
      const node =
        numPoints === undefined ? request.node : { ...request.node, numPoints };
      const data = decodeLasRecords(plan, node, records, {
        computeBounds: request.computeBounds,
      });
      const color = plan.color;
      send(
        {
          kind: "done",
          id: request.id,
          data,
          color: color && {
            shift: color.shift,
            scale: color.scale,
            shiftResolved: color.shiftResolved,
          },
        },
        [...data.transferList],
      );
    } catch (error) {
      fail(request.id, error);
    }
  });
}
