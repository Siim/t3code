import * as NodeDgram from "node:dgram";

import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { LAN_MULTICAST_GROUP, LAN_PORT } from "./LanProtocol.ts";

export class LanMulticastError extends Schema.TaggedError<LanMulticastError>()(
  "LanMulticastError",
  {
    operation: Schema.Literals(["interfaces", "open", "join", "send", "receive"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Multicast on the local network failed (${this.operation}).`;
  }
}

export interface LanPacket {
  /** The source address the packet arrived with. */
  readonly address: string;
  readonly bytes: Uint8Array;
}

export interface LanMulticastSocket {
  /** What anyone sent to the group on an interface this socket sent from, or to the port. */
  readonly packets: Stream.Stream<LanPacket, LanMulticastError>;
  /** Sends to the group from the interface that has this address, and starts listening there. */
  readonly send: (via: string, bytes: Uint8Array) => Effect.Effect<void, LanMulticastError>;
}

/** The UDP socket under `LanBeacon`, apart so tests need no network. */
export class LanBeaconMulticast extends Context.Service<
  LanBeaconMulticast,
  { readonly open: Effect.Effect<LanMulticastSocket, LanMulticastError, Scope.Scope> }
>()("t3/lan/LanBeaconMulticast") {}

const PACKET_BACKLOG = 64;

const open = Effect.gen(function* () {
  const failed = (operation: LanMulticastError["operation"]) => (cause: unknown) =>
    new LanMulticastError({ operation, cause });
  const packets = yield* Queue.dropping<LanPacket, LanMulticastError>(PACKET_BACKLOG);
  const socket = yield* Effect.acquireRelease(
    // `reuseAddr` alone lets every server on this machine hear the group.
    Effect.sync(() => NodeDgram.createSocket({ type: "udp4", reuseAddr: true })),
    (opened) => Effect.sync(() => opened.close()),
  );
  socket.on("message", (bytes, { address }) => Queue.offerUnsafe(packets, { address, bytes }));
  // Node throws an "error" nobody listens for, which would end the server.
  socket.on("error", (cause) =>
    Queue.failCauseUnsafe(packets, Cause.fail(failed("receive")(cause))),
  );
  yield* Effect.callback<void, LanMulticastError>((resume) => {
    socket.once("error", (cause) => resume(Effect.fail(failed("open")(cause))));
    socket.bind(LAN_PORT, () => resume(Effect.void));
  });
  yield* Effect.try({
    try: () => {
      socket.setMulticastTTL(1);
      socket.setMulticastLoopback(true);
    },
    catch: failed("open"),
  });

  const joined = new Set<string>();
  const sending = yield* Semaphore.make(1);
  // Untraced: this runs for every packet.
  const send = Effect.fnUntraced(
    function* (via: string, bytes: Uint8Array) {
      yield* Effect.try({
        try: () => {
          if (!joined.has(via)) socket.addMembership(LAN_MULTICAST_GROUP, via);
          joined.add(via);
          socket.setMulticastInterface(via);
        },
        catch: failed("join"),
      });
      yield* Effect.callback<void, LanMulticastError>((resume) => {
        socket.send(bytes, LAN_PORT, LAN_MULTICAST_GROUP, (cause) =>
          resume(cause ? Effect.fail(failed("send")(cause)) : Effect.void),
        );
      });
    },
    // The outgoing interface belongs to the socket, and Node sends a moment after `send` returns.
    Effect.uninterruptible,
    sending.withPermits(1),
  );
  return { packets: Stream.fromQueue(packets), send };
});

export const layer = Layer.succeed(LanBeaconMulticast, { open });
