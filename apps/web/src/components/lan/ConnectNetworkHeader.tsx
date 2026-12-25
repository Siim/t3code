import { T, Var } from "gt-react";
import type { ReactNode } from "react";

import { DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";

export function ConnectNetworkHeader({
  from = null,
  children,
}: {
  /** The computer that asks, when it has to be named. */
  readonly from?: string | null;
  readonly children: ReactNode;
}) {
  return (
    <DialogHeader>
      <DialogTitle>
        <T>Connect your network</T>
      </DialogTitle>
      {from === null ? null : (
        <p className="text-sm font-medium wrap-anywhere">
          <T>
            Asking from{" "}
            <Var>
              <bdi>{from}</bdi>
            </Var>
          </T>
        </p>
      )}
      <DialogDescription aria-live="polite">{children}</DialogDescription>
    </DialogHeader>
  );
}
