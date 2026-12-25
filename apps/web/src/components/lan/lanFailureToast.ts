import { lanCallFailure } from "@t3tools/client-runtime/state/lan";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { getMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../ui/toast";

/** Whether the call worked. Says why in a toast when it did not. */
export async function lanCallWorked(
  result: AtomCommandResult<unknown, unknown>,
  failureTitle: string,
): Promise<boolean> {
  const failure = lanCallFailure(result);
  if (failure !== null) {
    const m = await getMessages();
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: failureTitle,
        description: m(failure),
      }),
    );
  }
  return result._tag === "Success";
}
