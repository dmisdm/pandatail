import { css } from "./styled-system/css";
import { card } from "./styled-system/recipes";

export const title = css({ textStyle: "title" });
export const surface = css({ layerStyle: "surface.raised" });
export const compactCard = card({ density: "compact" });
export const regularCard = card();
