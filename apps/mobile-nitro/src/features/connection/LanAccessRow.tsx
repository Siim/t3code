import { lanAccessUpTo } from "@t3tools/client-runtime/lan-network";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";

import { useMessages } from "../../i18n/messages.ts";
import { MatrixListRow } from "../settings/EnvironmentMatrix.tsx";
import { accessLabel, LINK_ACCESS_CHOICES } from "../thread/LinkRequestCard.tsx";

/** What agents on one computer may do on another, picked from a menu of the levels up to `most`. */
export function LanAccessRow(props: {
  readonly title: string;
  readonly access: AuthMcpClientAccess;
  readonly most: AuthMcpClientAccess;
  readonly disabled: boolean;
  readonly onChange: (access: AuthMcpClientAccess) => void;
}) {
  const m = useMessages();
  const { access } = props;
  const offered = lanAccessUpTo(props.most);
  const choices = LINK_ACCESS_CHOICES.filter((choice) => offered.includes(choice.access));
  const description = choices.find((choice) => choice.access === access)?.description;
  return (
    <MatrixListRow
      title={props.title}
      note={description === undefined ? null : { tone: "muted", text: description }}
      value={accessLabel(access, m)}
      {...(props.disabled || choices.length < 2
        ? {}
        : {
            menu: {
              items: choices.map((choice) => ({
                id: choice.access,
                title: m(choice.label),
                subtitle: m(choice.description),
                group: "",
                on: choice.access === access,
              })),
              onSelect: (id) => {
                const picked = choices.find((choice) => choice.access === id);
                if (picked !== undefined) props.onChange(picked.access);
              },
            },
          })}
    />
  );
}
