import type { AppDatabase } from "./db";
import { prepared } from "./statements";

/** A repository's record older than this is dropped on the next write: nothing watches it. */
export const PULL_READ_KEPT_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The newest read of each GitHub repository's open pull requests
 * (docs/forge.md, "Recorded reads"). The one writer of `pull_reads`: a
 * write replaces the repository's row whole and drops every row nothing
 * has read for a week, so the table holds only the repositories the app
 * watches. The snapshot is the provider's own JSON; this store never reads
 * inside it.
 */
export class PullReadStore {
  constructor(private readonly db: AppDatabase) {}

  read(repo: string): { readAt: number; snapshot: string } | undefined {
    // i18n-exempt: SQL, never shown to a person
    const row = prepared(this.db, "SELECT read_at, snapshot FROM pull_reads WHERE repo = ?").get(
      repo,
    ) as { read_at: number; snapshot: string } | undefined;
    return row ? { readAt: row.read_at, snapshot: row.snapshot } : undefined;
  }

  write(repo: string, readAt: number, snapshot: string): void {
    prepared(
      this.db,
      // i18n-exempt: SQL, never shown to a person
      "INSERT INTO pull_reads (repo, read_at, snapshot) VALUES (?, ?, ?) ON CONFLICT(repo) DO UPDATE SET read_at = excluded.read_at, snapshot = excluded.snapshot",
    ).run(repo, readAt, snapshot);
    // i18n-exempt: SQL, never shown to a person
    prepared(this.db, "DELETE FROM pull_reads WHERE read_at < ?").run(readAt - PULL_READ_KEPT_MS);
  }
}
