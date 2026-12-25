import { useAtomValue } from "@effect/atom-react";
import { lanRequestKey, shownLanRequest } from "@t3tools/client-runtime/lan-network";
import { lazy, Suspense, useState } from "react";

import { DialogWindow } from "../DialogWindow";
import { hiddenLanRequestsAtom, hideLanRequest, usePendingLanRequests } from "./lanRequests";

const LazyLanRequestDialog = lazy(() =>
  import("./LanRequestDialog").then((module) => ({ default: module.LanRequestDialog })),
);

/**
 * Asks about computers that want to connect, one at a time. Closing the dialog answers nothing:
 * the request stays in Settings until someone answers it or it runs out.
 */
export function LanRequestDialogHost() {
  const pending = usePendingLanRequests();
  const hidden = useAtomValue(hiddenLanRequestsAtom);
  const [shownKey, setShownKey] = useState<string | null>(null);
  const [needed, setNeeded] = useState(false);
  const shown = shownLanRequest(pending, hidden, shownKey);
  const key = shown === null ? null : lanRequestKey(shown);
  if (key !== shownKey) setShownKey(key);
  if (key !== null && !needed) setNeeded(true);

  const hide = () => {
    if (key !== null) hideLanRequest(key);
  };
  return (
    <DialogWindow open={key !== null} onWindowClosed={hide}>
      {needed ? (
        <Suspense fallback={null}>
          <LazyLanRequestDialog pending={shown} onClose={hide} />
        </Suspense>
      ) : null}
    </DialogWindow>
  );
}
