import { useAtomValue } from "@effect/atom-react";
import { lazy, Suspense } from "react";

import { closeConnectNetwork, connectNetworkRequestAtom } from "../../state/lan";
import { DialogWindow } from "../DialogWindow";

const LazyConnectNetworkDialog = lazy(() =>
  import("./ConnectNetworkDialog").then((module) => ({ default: module.ConnectNetworkDialog })),
);

/** Hosted once at the root: `openConnectNetwork` opens it from anywhere. */
export function ConnectNetworkDialogHost() {
  const request = useAtomValue(connectNetworkRequestAtom);
  if (request === null) return null;
  return (
    <DialogWindow key={request.id} onWindowClosed={() => closeConnectNetwork(request)}>
      <Suspense fallback={null}>
        <LazyConnectNetworkDialog request={request} />
      </Suspense>
    </DialogWindow>
  );
}
