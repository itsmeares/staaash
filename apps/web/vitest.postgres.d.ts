import "vite-plus/test";

declare module "vitest" {
  export interface ProvidedContext {
    postgresControlUrl: string;
    postgresDatabaseName: string;
    postgresStorageRoot: string;
  }
}
