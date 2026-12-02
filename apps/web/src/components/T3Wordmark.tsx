import type { SVGProps } from "react";
import { T3_WORDMARK_PATH, T3_WORDMARK_VIEWBOX } from "@t3tools/shared/t3Wordmark";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox={T3_WORDMARK_VIEWBOX} xmlns="http://www.w3.org/2000/svg">
      <path d={T3_WORDMARK_PATH} fill="currentColor" />
    </svg>
  );
}
