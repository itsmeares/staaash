/**
 * Docker Compose pastes values into text as they are, so it cannot build a
 * database address from a password with `/`, `#` or `?` in it. It passes the
 * parts instead, and the address is built here with each part escaped.
 *
 * A full DATABASE_URL still wins: older compose files, the Windows server and
 * development all set one. Importing this module fills process.env, so the
 * server and the worker import it before anything reads the address.
 */
export const fillDatabaseUrl = (env: Record<string, string | undefined>) => {
  if (env.DATABASE_URL || !env.DB_PASSWORD) return;
  const user = encodeURIComponent(env.DB_USERNAME || "postgres");
  const password = encodeURIComponent(env.DB_PASSWORD);
  const name = encodeURIComponent(env.DB_DATABASE_NAME || "staaash");
  env.DATABASE_URL = `postgresql://${user}:${password}@db:5432/${name}`;
};

fillDatabaseUrl(process.env);
