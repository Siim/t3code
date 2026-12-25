import { lanAccessUpTo } from "@t3tools/client-runtime/lan-network";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import { useMessages } from "gt-react";

import { accessConfig } from "../auth/ConnectAgentSurface";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

/** `LinkAccessPicker`'s choice as a compact control, for a row that says what it is about. */
export function LanAccessSelect({
  value,
  onChange,
  most = "full-access",
  labelledBy,
  disabled = false,
}: {
  readonly value: AuthMcpClientAccess;
  readonly onChange: (access: AuthMcpClientAccess) => void;
  /** Offers nothing above this. */
  readonly most?: AuthMcpClientAccess;
  /** Ids of the row's own label, which names this control. */
  readonly labelledBy: string;
  readonly disabled?: boolean;
}) {
  const m = useMessages();
  const selected = accessConfig[value];
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger size="sm" aria-labelledby={labelledBy}>
        <SelectValue>
          <span className="flex items-center gap-2">
            <selected.icon aria-hidden className="size-4" />
            {m(selected.label)}
          </span>
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {lanAccessUpTo(most).map((option) => {
          const { label, description, icon: Icon } = accessConfig[option];
          return (
            <SelectItem key={option} value={option} hideIndicator>
              <span className="grid min-w-0 gap-0.5 py-0.5">
                <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                  <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                  {m(label)}
                </span>
                <span className="text-xs leading-4 text-muted-foreground">{m(description)}</span>
              </span>
            </SelectItem>
          );
        })}
      </SelectPopup>
    </Select>
  );
}
