import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";

interface LanForward {
  readonly environmentId: EnvironmentId;
  /**
   * Names the key that every connection through it proves, without giving the key away. Another
   * machine can take over an environment ID, so a token goes only where the same key answers.
   */
  readonly keyId: string;
}

/**
 * The loopback addresses this process holds as ways to machines on the local network, each with
 * the machine it leads to. Any program on this computer can listen on a forward's port while it is
 * not held, so nothing secret may go to a forward's address that is missing here.
 */
export const LanForwards = Context.Reference<Map<string, LanForward>>("t3/lan/LanForwards", {
  defaultValue: () => new Map(),
});
