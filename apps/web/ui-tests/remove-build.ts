import { rm } from "node:fs/promises";
import path from "node:path";

/** Every run builds the app into its own folder. Nothing opens it again. */
export default () =>
  rm(
    path.resolve(
      import.meta.dirname,
      "../node_modules/.vite-ui",
      process.env.STAAASH_UI_TEST_PORT!,
    ),
    { recursive: true, force: true },
  );
