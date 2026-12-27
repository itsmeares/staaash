/**
 * Fingers are the main way to use this screen. Firefox on Android calls a
 * screen that also takes a pen precise and nothing else, but only a mouse can
 * hover. The `pointer-coarse` variant in theme.css asks the same.
 */
export const TOUCH_SCREEN =
  "(pointer: coarse) or ((pointer: fine) and (hover: none))";
