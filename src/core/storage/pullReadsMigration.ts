import type { AppDatabase } from "./db";

/**
 * The newest read of each GitHub repository's open pull requests and
 * default branch, one row a repository (docs/forge.md, "Recorded reads"),
 * so a restart reads from the record before it asks GitHub again. Empty on
 * every existing install. `PullReadStore` is the only writer; no published
 * view reads it. Dropping the table reverses it
 * (docs/saved-data-compatibility.md, "Recorded pull request reads").
 */
export function addPullReads(db: AppDatabase): void {
  // i18n-exempt: SQL, never shown to a person
  db.exec(`
    CREATE TABLE pull_reads (
      repo TEXT PRIMARY KEY,
      read_at INTEGER NOT NULL,
      snapshot TEXT NOT NULL
    );
  `);
}
