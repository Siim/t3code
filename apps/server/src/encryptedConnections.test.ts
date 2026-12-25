// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- This is about raw sockets.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { expect, it } from "@effect/vitest";

import { acceptEncryptedConnections, identityFrom } from "./encryptedConnections.ts";

it("shows a connection to other listeners before its first byte, and outlives its reset", async () => {
  await using server = NodeHttp.createServer();
  acceptEncryptedConnections(server, identityFrom(new Uint8Array(32).fill(7)));
  server.on("request", (_request, response) => response.end("still here"));
  // As the private network filter does, which must refuse a stranger without reading from it.
  const accepted = Promise.withResolvers<NodeNet.Socket>();
  server.once("connection", accepted.resolve);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;

  const silent = NodeNet.connect(port, "127.0.0.1");
  const socket = await accepted.promise;
  // Not `events.once`, which would handle the reset in the server's place.
  const closed = new Promise((resolve) => socket.once("close", resolve));
  silent.resetAndDestroy();
  await closed;

  const response = await fetch(`http://127.0.0.1:${port}`, { headers: { connection: "close" } });
  expect(await response.text()).toBe("still here");
});
