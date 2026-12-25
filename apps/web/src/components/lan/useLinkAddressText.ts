import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { parseUrl } from "@t3tools/shared/url";
import { useGT } from "gt-react";

import { useLanSnapshot } from "../../state/lan";

/**
 * How to show an address `environmentId` links at. One over the local network is a port on that
 * computer's own loopback, which tells a person nothing.
 */
export function useLinkAddressText(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const peers = useLanSnapshot(environmentId)?.peers ?? [];
  return (url: string) => {
    const origin = parseUrl(url)?.origin;
    return origin !== undefined && peers.some((peer) => parseUrl(peer.url)?.origin === origin)
      ? gt`Local network`
      : url;
  };
}
