import { T } from "gt-react";
import { useState } from "react";

import { useEnvironments } from "../../state/environments";
import { AddEnvironmentDialog } from "../settings/AddEnvironmentDialog";
import { Button } from "../ui/button";
import { DialogFooter, DialogPanel } from "../ui/dialog";
import { ConnectNetworkHeader } from "./ConnectNetworkHeader";

export function NothingFound({
  from,
  text,
  onAddingChange,
  onClose,
}: {
  readonly from: string | null;
  readonly text: string;
  readonly onAddingChange: (adding: boolean) => void;
  readonly onClose: () => void;
}) {
  return (
    <>
      <ConnectNetworkHeader from={from}>{text}</ConnectNetworkHeader>
      <DialogPanel>
        <div className="space-y-1.5 text-sm">
          <p className="font-medium">
            <T>Not here yet? Check on the other computer that</T>
          </p>
          <ul className="list-disc space-y-1 ps-5 text-muted-foreground">
            <li>
              <T>it is on the same network</T>
            </li>
            <li>
              <T>T3 Code is open and up to date</T>
            </li>
            <li>
              <T>“Visible on your network” is on in Settings</T>
            </li>
          </ul>
        </div>
        <AddByAddress onOpenChange={onAddingChange} />
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={onClose}>
          <T context="button, closes the dialog">Close</T>
        </Button>
      </DialogFooter>
    </>
  );
}

/** The add-environment dialog, which brings its own button, for a computer nothing finds. */
export function AddByAddress({ onOpenChange }: { readonly onOpenChange: (open: boolean) => void }) {
  const { environments } = useEnvironments();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-sm">
      <span className="min-w-0">
        <T>Know its address? Add it with a pairing code.</T>
      </span>
      <AddEnvironmentDialog
        open={open}
        routeTarget={null}
        error={error}
        savedEnvironments={environments}
        onOpenChange={(next) => {
          setOpen(next);
          onOpenChange(next);
          if (!next) setError(null);
        }}
        onErrorChange={setError}
      />
    </div>
  );
}
