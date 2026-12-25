// oxlint-disable effecttsgo/node-builtin-import -- Effect's HTTP server and client take no sockets opened elsewhere.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

import * as Effect from "effect/Effect";

/** Below the main server's own limit, so that no request meets a connection it is closing. */
const IDLE_TIMEOUT_MS = 90_000;

/** These concern one connection. Node writes the ones the next connection needs. */
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "upgrade",
];
/** Node frames a body by these, and `Host` is required, so `Connection` cannot remove them. */
const NEVER_HOP_BY_HOP = new Set(["content-length", "host", "transfer-encoding"]);

// A browser keeps one set of cookies for all ports of 127.0.0.1. So the session cookie for this
// machine's own server would reach the other machine, and that one could replace or clear it.
const KEPT_FROM_PEER = new Set([...HOP_BY_HOP, "cookie"]);
const KEPT_FROM_CLIENT = new Set([
  ...HOP_BY_HOP,
  "clear-site-data",
  "set-cookie",
  "transfer-encoding",
]);

/**
 * Gives a document of the other machine an origin of its own, and every pop-up it opens as well.
 * Otherwise it would run on 127.0.0.1, as this machine's own server does. Browsers enforce each
 * policy they get, so one from the peer can only forbid more.
 */
const SANDBOX = "sandbox allow-scripts allow-forms allow-popups allow-downloads";

const PAGE_DESTINATIONS = new Set(["document", "embed", "frame", "iframe", "object"]);

const ignoreError = () => undefined;

/** Whether a browser would show the answer as a page. Without fetch metadata, `Accept` tells. */
const opensPage = ({ headers }: NodeHttp.IncomingMessage) =>
  headers["sec-fetch-mode"] === "navigate" ||
  PAGE_DESTINATIONS.has(String(headers["sec-fetch-dest"])) ||
  headers.accept?.includes("text/html") === true;

/** A service worker could answer for this address without the sandbox, also once we are gone. */
const installsServiceWorker = ({ headers }: NodeHttp.IncomingMessage) =>
  headers["service-worker"] !== undefined || headers["sec-fetch-dest"] === "serviceworker";

const isMultipart = ({ headersDistinct }: NodeHttp.IncomingMessage) =>
  headersDistinct["content-type"]?.some((type) => /multipart/i.test(type)) === true;

type Header = readonly [name: string, value: string];

/** The headers as they came, in name and order, without `withheld` and what `Connection` names. */
const relayedHeaders = (
  { headers, rawHeaders }: NodeHttp.IncomingMessage,
  withheld: ReadonlySet<string>,
) => {
  const named = new Set(
    (headers.connection ?? "").split(",").map((name) => name.trim().toLowerCase()),
  );
  const relayed: Array<Header> = [];
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]!;
    const lowerName = name.toLowerCase();
    if (withheld.has(lowerName)) continue;
    if (named.has(lowerName) && !NEVER_HOP_BY_HOP.has(lowerName)) continue;
    relayed.push([name, rawHeaders[index + 1]!]);
  }
  return relayed;
};

/**
 * The headers of an answer for the client, with `SANDBOX` unless no browser can run what it holds.
 * It does not depend on the kind of request: a browser may store what a fetch got, and show that
 * as a page later without asking again.
 */
const answerHeaders = (answer: NodeHttp.IncomingMessage): ReadonlyArray<Header> => {
  // Judged by what is relayed, since `Connection` can name any header of the peer's.
  const relayed = relayedHeaders(answer, KEPT_FROM_CLIENT);
  const without = (...names: ReadonlyArray<string>) =>
    relayed.filter(([name]) => !names.includes(name.toLowerCase()));
  // Browsers differ in which of several values they go by, so only a single one counts.
  const isOnly = (wanted: string, pattern: RegExp) => {
    const values = relayed.filter(([name]) => name.toLowerCase() === wanted);
    return values.length === 1 && pattern.test(values[0]![1]);
  };
  const sandbox: Header = ["Content-Security-Policy", SANDBOX];
  const nosniff: Header = ["X-Content-Type-Options", "nosniff"];
  const isPdf = isOnly("content-type", /^application\/pdf$/i);
  // A browser copies the headers of a 304 or 206 onto the answer it has stored. There they could
  // take the place of the sandbox, or put one on a PDF.
  const shownBy = ["content-disposition", "content-security-policy", "x-content-type-options"];
  if (answer.statusCode === 304) return without(...shownBy, "content-type");
  if (isMultipart(answer)) {
    return [...without("cache-control"), ["Cache-Control", "no-store"], sandbox];
  }
  if (answer.statusCode === 206 && isPdf) return [...without(...shownBy), nosniff];
  // Browsers show no PDF in a sandbox, and only save an attachment.
  const isSaved = isOnly("content-disposition", /^attachment\s*(?:;|$)/i);
  if (answer.statusCode === 200 && (isPdf || isSaved)) {
    return [...without("x-content-type-options"), nosniff];
  }
  return [...relayed, sandbox];
};

const upgradeHeaders = (message: NodeHttp.IncomingMessage): ReadonlyArray<Header> => [
  ["Connection", "Upgrade"],
  ["Upgrade", message.headers.upgrade ?? ""],
];

const switchingProtocols = (answer: NodeHttp.IncomingMessage) => {
  const headers = [...relayedHeaders(answer, KEPT_FROM_CLIENT), ...upgradeHeaders(answer)];
  const lines = headers.map(([name, value]) => `${name}: ${value}\r\n`);
  return `HTTP/1.1 101 ${answer.statusMessage ?? ""}\r\n${lines.join("")}\r\n`;
};

/** Copies both ways until both sides have ended, or either breaks. */
const join = (client: NodeNet.Socket, peer: NodeNet.Socket, done: () => void) => {
  // Each pipeline listens on both sockets, which passes Node's warning about more than 10.
  for (const socket of [client, peer]) socket.setMaxListeners(20);
  let copying = 2;
  const onDone = (error?: Error | null) => {
    copying -= 1;
    if (error || copying === 0) done();
  };
  NodeStream.pipeline(client, peer, onDone);
  NodeStream.pipeline(peer, client, onDone);
};

/**
 * Relays what `client` asks to the HTTP server that `peer` leads to, until either closes; the
 * caller then destroys both. It reads HTTP instead of copying bytes, because the client can be a
 * browser, which treats every port of 127.0.0.1 as one site.
 */
export const relay = (client: NodeNet.Socket, peer: NodeNet.Socket) =>
  Effect.callback<void>((resume) => {
    const done = () => resume(Effect.void);
    // One connection for one connection, so that either end closing ends the other.
    const agent = new NodeHttp.Agent({ keepAlive: true, maxSockets: 1 });
    agent.createConnection = () => peer;
    /** Requests that have not been answered in full. */
    let open = 0;

    const send = (
      request: NodeHttp.IncomingMessage,
      headers: ReadonlyArray<Header>,
      onAnswer: (answer: NodeHttp.IncomingMessage, sent: NodeHttp.ClientRequest) => void,
    ) => {
      open += 1;
      let answered = false;
      // Node checks more when it writes than when it reads, and an exception in a listener would
      // end the process.
      try {
        // Without this the agent would ask for another connection.
        if (peer.destroyed) throw new Error("The other machine hung up.");
        const sent = NodeHttp.request({
          agent,
          method: request.method,
          path: request.url,
          headers: headers.flat(),
        });
        sent.on("response", (answer) => {
          answered = true;
          try {
            onAnswer(answer, sent);
          } catch {
            done();
          }
        });
        sent.on("error", () => {
          // Once there is an answer, its own stream tells whether all of it arrived.
          if (!answered) done();
        });
        return sent;
      } catch {
        done();
        return undefined;
      }
    };

    const answerWith = (
      response: NodeHttp.ServerResponse,
      answer: NodeHttp.IncomingMessage,
      keepAlive: boolean,
    ) => {
      if (!keepAlive) response.shouldKeepAlive = false;
      response.sendDate = false;
      response.writeHead(
        answer.statusCode ?? 0,
        answer.statusMessage,
        answerHeaders(answer).flat(),
      );
      // Or a stream whose first event is far away would look like no answer at all.
      response.flushHeaders();
      NodeStream.pipeline(answer, response, (error) => {
        open -= 1;
        if (error) done();
        else if (peer.destroyed) client.destroySoon();
      });
    };

    const refuse = (response: NodeHttp.ServerResponse) => {
      response.shouldKeepAlive = false;
      response.once("finish", () => client.destroySoon());
      response.writeHead(403, { "cache-control": "no-store" }).end();
    };

    const onRequest: NodeHttp.RequestListener = (request, response) => {
      response.on("error", ignoreError);
      if (installsServiceWorker(request)) {
        refuse(response);
        return;
      }
      const sent = send(
        request,
        relayedHeaders(request, KEPT_FROM_PEER),
        (answer, { shouldKeepAlive }) => {
          // Each part brings its own headers, and in some browsers its own policy.
          if (isMultipart(answer) && opensPage(request)) refuse(response);
          else answerWith(response, answer, shouldKeepAlive);
        },
      );
      if (sent === undefined) return;
      sent.on("continue", () => response.writeContinue());
      // The peer may answer and hang up before it has read the whole upload.
      sent.once("close", () => request.resume());
      sent.flushHeaders();
      request.pipe(sent);
    };

    const server = NodeHttp.createServer({
      // An upload or a stream may take any time. The main server at the far end sets the limits.
      headersTimeout: 0,
      requestTimeout: 0,
      keepAliveTimeout: IDLE_TIMEOUT_MS,
    });
    server.on("request", onRequest);
    // Without a listener Node says `100 Continue` itself, before the peer accepts the upload.
    server.on("checkContinue", onRequest);
    server.on("upgrade", (request, _socket, head) => {
      const sent = send(
        request,
        [...relayedHeaders(request, KEPT_FROM_PEER), ...upgradeHeaders(request)],
        (answer) => {
          const response = new NodeHttp.ServerResponse(request);
          response.on("error", ignoreError);
          response.once("finish", () => client.destroySoon());
          response.assignSocket(client);
          answerWith(response, answer, false);
        },
      );
      if (sent === undefined) return;
      sent.on("upgrade", (answer, _peer, early) => {
        peer.allowHalfOpen = true;
        client.write(switchingProtocols(answer), "latin1");
        if (early.length > 0) peer.unshift(early);
        if (head.length > 0) client.unshift(head);
        join(client, peer, done);
      });
      sent.end();
    });

    client.once("close", done);
    // Between requests nothing else notices that the peer only ended its side.
    peer.allowHalfOpen = false;
    peer.once("close", () => {
      if (open === 0) client.destroySoon();
    });
    server.emit("connection", client);
  });
