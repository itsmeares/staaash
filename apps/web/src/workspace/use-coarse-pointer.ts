import { TOUCH_SCREEN } from "@/lib/touch-screen";

import { useMediaQuery } from "./use-media-query";

export const useCoarsePointer = () => useMediaQuery(TOUCH_SCREEN);
