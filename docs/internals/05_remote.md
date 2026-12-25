# Remote architecture

Each connection joins a client to one environment over HTTP and WebSocket. Direct access, Tailscale,
SSH, and T3 Connect change how the client reaches the server; they do not introduce a different
execution model.

## Identity is independent of the route

- An environment keeps its ID across restarts and endpoint changes. Repository identity can
  correlate clones across environments (preferring `upstream` for PR features, grouping forks by
  `origin`), but work never silently crosses environments.
- [Environment ID initialization](../../apps/server/src/environment/ServerEnvironment.ts) publishes
  atomically and retains repair state so concurrent initializers choose the same winner; do not
  sweep that recovery state as temp cleanup.
- **Routes are untrusted hints.** Only the connecting client can prove reachability. Never fall back
  to loopback when a shareable endpoint is unavailable (loopback names the client's own machine).
  Verify a direct or learned route answers as the expected environment before sending credentials,
  and never let a token paired over HTTPS downgrade to plain HTTP.
- Pull request routing trust covers the saved route set: adding or changing a route revokes trust;
  reordering does not.

## Peer links

A [peer link](../../apps/server/src/peer/PeerLinks.ts) lets one environment's agents work in another
by signing in to the target's `/mcp` as an ordinary OAuth client (`t3code-peer-link`). The receiving
side lists and revokes it in Sharing & access like any other session, and owns its expiry/renewal.

- **Mode ceilings always narrow.** Forwarded calls carry the calling agent's modes in
  `T3-Mode-Limit`, which the receiving `/mcp` can only intersect downward with the link's approved
  access.
- **Non-full-access links are fenced by `linkOrigin`.** Threads launched by a peer link (and their
  derived forks, subagents, and spawned threads) carry an immutable `linkOrigin` stamp enforced in
  shared access rules ([`mcp/linkOrigin.ts`](../../apps/server/src/mcp/linkOrigin.ts)). Below full
  access, linked work can mutate only threads with the same origin, cannot touch projects, settings,
  scheduled tasks, or further links, and skips project setup scripts and worktree layout commands
  (in a project that declares a layout, a worktree launch or handoff for such a thread fails;
  restoring a missing folder brings back plain checkouts). Full-access links are not fenced because
  their agents already run as the receiving OS user. Being unfenced only answers who asked: a
  layout command still runs only with a person's approval of its text, and for an agent only from
  a thread in Full access, both checked in
  [`TaskFolders`](../../apps/server/src/workspace/TaskFolders.ts) at every run.
- **Namespace idempotency keys.** All callers on the linking side share one session on the receiving
  side, so idempotency keys must be hashed with the caller's namespace before forwarding.
- **Clients read linked threads as standard thread streams.**
  [`PeerThreadRelay`](../../apps/server/src/peer/PeerThreadRelay.ts) proxies the same stream format
  read-only so there is no second transcript schema to maintain.

### Peer links over the local network

[`LanNetwork`](../../apps/server/src/lan/LanNetwork.ts) finds machines on the LAN and ends in ordinary
peer links, carried by an encrypted [`LanChannel`](../../apps/server/src/lan/LanChannel.ts).

- **Loopback forwards keep `peerOrigin`'s rule.** It refuses plain HTTP to a LAN address, where the
  pairing code and token would travel in the clear. A LAN peer is therefore reached at a port on
  this machine's own loopback that leads into the channel; do not relax the rule instead. That
  address means nothing on any other device.
- **A forward belongs to one key.** Links and clients save its URL, so the port is kept across
  restarts. But any local program can listen there once the server stops, and another machine can
  take over an environment ID; either would be sent the link's token. So
  [`PeerLinks`](../../apps/server/src/peer/PeerLinks.ts) stores the address with the name of the
  peer's key, and uses it only while this process holds the forward to that key. A new key gets a new
  port, so nothing saved for the old one leads to it. The mark also tells a forward from a loopback
  address a person entered.
- **A forward relays HTTP, not bytes, because all ports of 127.0.0.1 share one set of cookies.** A
  peer's script there could act as the person on this machine's own server. So
  [`LanForwardHttp`](../../apps/server/src/lan/LanForwardHttp.ts) passes no cookies in either
  direction and adds a sandbox policy to what a browser could show as a document. It does so on
  answers to a fetch as well, since a browser may show a stored one as a page later. PDFs, which do not
  open in a sandbox, and attachments are exempt. Service workers are refused, because one could
  answer without the policy. HTML previews work like this, but a peer's own web app does not.
- **The confirmed key is the identity.** Beacons, `hello`, and every name, address and environment ID
  in them are hints anyone on the network can forge. They may decide where to dial, since a wrong
  machine fails the keyed handshake, but never whom to trust. Nor may an ID alone turn a machine
  away, or anyone could keep its real owner out by posing as it.
- **An environment ID in use is replaced only with a person's knowledge.** A request or found machine
  can claim the ID of a computer connected here, over the LAN or by any other link. `replaces` names
  that computer, and clients must show it. A link over another route names no key, so `replaces` is
  also set when it is the same computer.
- **A person confirms on both sides.** Six digits hold only because the asker commits to its key and
  nonce before it sees the other side's. Someone in the middle can then only guess, once for every
  key and nonce a side hands out, whether or not a person ever sees that request. So the asker takes
  one answer per ask, and the asked machine [limits how many requests it
  takes](../../apps/server/src/lan/LanNetworkState.ts). One computer can use many addresses, so that
  limit is for everyone together, although using it up keeps others out for a while. Allow on the
  asked machine is not enough: that answer arrives unauthenticated, so a fake machine could claim
  "allowed" and be given access to the asker. Neither side hands out a link code before the asker's
  person confirms.
- **An introduction gives the introducer nothing new.** The asker passes on keys so that N machines
  need N-1 approvals. A receiver takes one in two cases only. A peer with full access both ways may
  introduce any machine, because it can already run anything here as this user; that is how a machine
  added later joins the ones already connected. A managed `maxRuntimeMode` below full access takes
  away that reason, and so the case. Any other asker may introduce only a machine that its request
  named, when a person here allowed that request both ways, and at no more than the access allowed.
  No person here looks at an introduced machine, so neither may introduce one whose environment ID
  already has a link or another key here, or one that a person here turned away.
- **Only a person undoes a disconnect or a block.** Both are stored with the machine's key. A
  disconnected machine may ask again, and confirming its code lifts the record. A blocked key is
  refused when a request reveals it, which is the first moment it is known, and unblocking only turns
  the block into a disconnect. A blocked machine can make a new key and ask again like any stranger,
  but loses every connection that knew the old key. For introductions the environment ID counts as
  well, since refusing one costs no more than a code. The check is repeated under the lock that
  admits a machine, because a person may act while it is connecting.
- **`c:` and `d:` connections stay apart.** The prefix on the channel's identity sends a connection to
  the control calls (`c:`) or to the environment's own HTTP server (`d:`). `c:` opens as soon as a
  person here allowed the machine, because finishing needs it; `d:` opens only once both people
  agreed and the machine was given something here. Any process on a peer can use its loopback
  forward, so a `d:` connection proves the machine but no caller: normal sessions still apply, and
  control calls must never be reachable through it.
- **Removing a key must also cut live connections.** The key is checked when a connection opens, so
  an open WebSocket outlives it. For the same reason a control call is judged by the key its
  connection proved, not by the environment ID it names.
- **Disconnect ends whatever came of a machine's codes**, since a session works over any route, not
  only the channel. Codes minted through the machine's link count as its own, and so do the sessions
  they start: its apps, and links of third machines. A code for a third machine is handed to the one
  that asked, so nothing here can tell who used it; that link ends too and has to be made again.
  Not traced is what a signed-in app mints itself, such as a pairing link in Sharing & access.

## Hosted web is a client

The hosted web app stores its connection catalog in the browser and connects directly to each
environment without proxying traffic. A [hosted pairing URL](../../apps/web/src/hostedPairing.ts)
puts the backend target in the query and the pairing secret in the URL fragment so the secret never
reaches the hosted origin, then strips it from history.

## Desktop previews tunnel loopback

A desktop webview for a remote environment keeps `localhost` URLs and tunnels loopback connections
through `/api/preview/tunnel` on the environment's own origin:

- **Fixed SOCKS5 proxy, not PAC.** Chromium ignores PAC scripts for loopback hosts. Use a fixed
  proxy that routes only loopback through the tunnel (excluding link-local addresses) and never
  falls back directly—a failed or disabled tunnel must error rather than silently load the
  reviewer's own localhost.
- **Media tickets and local-owner check.** Desktop main holds no environment credentials, so the
  renderer supplies a media ticket per connection (also tracking route switches). Because Chromium
  cannot authenticate to SOCKS5 and a forwarded port is a plain local port, on Linux and macOS both
  listeners serve only connections the system attributes to the current OS user (`/proc/net/tcp`
  on Linux, `lsof` on macOS), and a connection whose owner cannot be read is refused. On Windows
  the listeners do not check the owner.

## Access and process ownership are separate

- Tailscale supplies an endpoint for normal pairing; auth remains the environment's responsibility.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops a remote server only if the launcher started
  it; a server discovered already running must survive client disconnect.
- Remote servers outlive client releases. Clients negotiate features via advertised capabilities
  rather than assuming version parity. Process replacement uses the
  [update protocol](./07_server-updates.md).
