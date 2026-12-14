import type { ColorValue } from "react-native";
import Svg, { Path, Polygon } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);
const ThemedPolygon = withUniwind(Polygon);

export function HarpiaWordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 710 / 815;
  return (
    <Svg
      accessibilityLabel="Harpia"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="145 90 710 815"
    >
      <ThemedPolygon
        points="234,104 388,355 372,370 259,261 224,196"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
      <ThemedPolygon
        points="776,196 741,261 628,370 612,355 766,104"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
      <ThemedPolygon
        points="175,202 360,381 344,396 306,377 242,336 191,284"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
      <ThemedPolygon
        points="809,284 758,336 694,377 656,396 640,381 825,202"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
      <ThemedPolygon
        points="500,306 435,319 460,396 404,368 352,418 324,403 346,449 454,513 500,482 546,513 654,449 676,403 648,418 596,368 540,396 565,319"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
      <ThemedPath
        d="M 500,501 L 463,526 L 448,576 L 395,587 L 447,601 L 476,632 L 500,704 L 524,632 L 553,601 L 605,587 L 552,576 L 537,526 Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
      <ThemedPolygon
        points="500,814 414,711 412,750 427,803 500,886 573,803 588,750 586,711"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
