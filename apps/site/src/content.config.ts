import { defineCollection } from "astro:content";
import { docsLoader } from "@astrojs/starlight/loaders";
import { docsSchema } from "@astrojs/starlight/schema";
import { glob } from "astro/loaders";
import { z } from "astro/zod";

export const collections = {
  docs: defineCollection({ loader: docsLoader(), schema: docsSchema() }),
  // One post per feature release, in a folder named after its version.
  releases: defineCollection({
    loader: glob({
      base: "./src/content/releases",
      pattern: "*/index.md",
      // The usual ids drop the dot from "2.3".
      generateId: ({ entry }) => entry.split("/")[0]!,
    }),
    schema: ({ image }) =>
      z.object({
        title: z.string(),
        description: z.string(),
        // Without a date the release isn't out, and only `astro dev` shows it.
        date: z.date().optional(),
        // The version number as a picture, 8:3.
        banner: image(),
        fixes: z
          .array(
            z.object({
              version: z.string(),
              date: z.date(),
              text: z.string(),
              security: z.boolean().default(false),
            }),
          )
          .default([]),
      }),
  }),
};
