import { formatLanCode } from "@t3tools/client-runtime/lan-network";
import { MaskedView, Text } from "nitro-ui-renderer";

import monoFont from "../../assets/fonts/MesloLGS-NF-Regular.ttf";
import { useTheme } from "../../ui/theme.ts";

/**
 * A code the person compares across two screens. Nitro Text has no accessibilityLabel, so the
 * digits VoiceOver reads one by one are clear text, seen through a mask of the code. TalkBack
 * reads the mask too, before them.
 */
export function LanCode(props: { readonly code: string; readonly fontSize: number }) {
  const theme = useTheme();
  const { code, fontSize } = props;
  return (
    <MaskedView
      maskElement={
        <Text font={monoFont} fontSize={fontSize} textAlign="center" numberOfLines={1}>
          {formatLanCode(code)}
        </Text>
      }
    >
      <Text
        font={monoFont}
        // Its 11 characters then take slightly more room than the 7 of the mask.
        fontSize={fontSize * 0.65}
        lineHeight={fontSize * 1.25}
        numberOfLines={1}
        color="#00000000"
        style={{ background: theme.foreground }}
      >
        {code.split("").join(" ")}
      </Text>
    </MaskedView>
  );
}
