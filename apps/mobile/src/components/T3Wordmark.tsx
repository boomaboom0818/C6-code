import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";
import {
  T3_WORDMARK_ASPECT_RATIO,
  T3_WORDMARK_PATH,
  T3_WORDMARK_VIEWBOX,
} from "@t3tools/shared/t3Wordmark";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  return (
    <Svg
      accessibilityLabel="C6"
      height={props.height}
      width={props.height * T3_WORDMARK_ASPECT_RATIO}
      viewBox={T3_WORDMARK_VIEWBOX}
    >
      <ThemedPath
        d={T3_WORDMARK_PATH}
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
