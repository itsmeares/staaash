import { describe, expect, it } from "vite-plus/test";

import { fillDatabaseUrl } from "./database-url";

describe("fillDatabaseUrl", () => {
  it("keeps every character of the password", () => {
    const password = "p/w#x?y@z%41 $q:&";
    const env: Record<string, string | undefined> = { DB_PASSWORD: password };

    fillDatabaseUrl(env);

    const url = new URL(env.DATABASE_URL!);
    expect(url.host).toBe("db:5432");
    expect(url.username).toBe("postgres");
    expect(decodeURIComponent(url.password)).toBe(password);
    expect(url.pathname).toBe("/staaash");
  });

  it("keeps the database name as compose wrote it", () => {
    const env: Record<string, string | undefined> = {
      DB_PASSWORD: "secret",
      DB_DATABASE_NAME: "my:db",
    };

    fillDatabaseUrl(env);

    expect(new URL(env.DATABASE_URL!).pathname).toBe("/my:db");
  });

  it("leaves a full DATABASE_URL alone", () => {
    const env: Record<string, string | undefined> = {
      DATABASE_URL: "postgresql://staaash:old@db:5432/staaash",
      DB_PASSWORD: "new",
    };

    fillDatabaseUrl(env);

    expect(env.DATABASE_URL).toBe("postgresql://staaash:old@db:5432/staaash");
  });
});
