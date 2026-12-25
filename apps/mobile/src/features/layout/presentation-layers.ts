import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { useEffect, useState } from "react";

import { appAtomRegistry } from "../../state/atom-registry";

/**
 * For a sheet that opens over whatever is on screen. Its host is mounted at the app root and in
 * each full-screen modal screen: the sheet presents from the topmost controller in its host's
 * window, and a full-screen modal takes the screens under it out of the window. The returned hook
 * is true in the most recently mounted host, which presents it.
 */
export function createPresentationLayers() {
  const hostLayersAtom = Atom.make<readonly object[]>([]).pipe(Atom.keepAlive);
  return function useIsTopPresentationLayer(): boolean {
    const [layer] = useState(() => ({}));
    // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this host as a presentation layer while it is mounted
    useEffect(() => {
      appAtomRegistry.update(hostLayersAtom, (layers) => [...layers, layer]);
      return () =>
        appAtomRegistry.update(hostLayersAtom, (layers) => layers.filter((l) => l !== layer));
    }, [layer]);
    return useAtomValue(hostLayersAtom).at(-1) === layer;
  };
}
