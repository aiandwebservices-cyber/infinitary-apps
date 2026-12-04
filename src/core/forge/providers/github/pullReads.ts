import { requestAbort } from "../../../session/requestLimit";
import { fetchWithin } from "../../api";
import {
  MAX_PULL_PAGES,
  PULL_PAGE_SIZE,
  PULL_SNAPSHOT_QUERY,
  parsePullPage,
  type RecordedPull,
  type RecordedRepository,
} from "./pullSnapshot";

/**
 * The one GraphQL read of a repository's open pull requests, shared by
 * every GitHub client the app builds (docs/forge.md, "Recorded reads"). A
 * quiet read takes the record while it is younger than `QUIET_AGE_MS`; a
 * read the person or the crew is waiting on names the time it asked and
 * takes only a read sent at or after it. Readers that ask together share one request, so a
 * repository costs one GraphQL call a minute however many tasks watch it.
 * A read that fails answers nothing, and the caller reads over REST as it
 * always did; the next try waits `FAILED_BACKOFF_MS`.
 */

export const QUIET_AGE_MS = 50_000;
export const FAILED_BACKOFF_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

/** `quiet`, or the time a read must not predate (`ForgeReadAge`). */
export type PullReadAge = "quiet" | number;

export type PullReadTarget = {
  /** The forge host the sign-in is for ("github.com"). */
  host: string;
  owner: string;
  name: string;
  graphqlUrl: string;
  token: () => Promise<string | undefined>;
  onSignInRejected?: () => void;
};

export type PullReadStorage = {
  read(repo: string): { readAt: number; snapshot: string } | undefined;
  write(repo: string, readAt: number, snapshot: string): void;
};

type Flight = { startedAt: number; promise: Promise<RecordedRepository | undefined> };

export class PullReads {
  private readonly kept = new Map<string, RecordedRepository>();
  private readonly flights = new Map<string, Flight>();
  private readonly failedAt = new Map<string, number>();

  constructor(
    private readonly options: {
      fetch: typeof fetch;
      store?: PullReadStorage;
      now?: () => number;
      /** Where a read's cost in points is counted. */
      points?: (host: string, points: number) => void;
      warn?: (message: string) => void;
    },
  ) {}

  /** The repository's record at the age asked, or undefined when GitHub could not be asked. */
  async repository(
    target: PullReadTarget,
    age: PullReadAge,
  ): Promise<RecordedRepository | undefined> {
    const key = keyOf(target);
    const asked = this.now();
    for (;;) {
      const kept = this.recorded(key);
      if (kept && (age === "quiet" ? asked - kept.readAt < QUIET_AGE_MS : kept.readAt >= age))
        return kept;
      const flight = this.flights.get(key);
      if (flight) {
        if (age === "quiet" || flight.startedAt >= age) return flight.promise;
        // A read already out may have left before what the caller waits on happened.
        await flight.promise;
        continue;
      }
      const failed = this.failedAt.get(key);
      if (failed !== undefined && asked - failed < FAILED_BACKOFF_MS) return undefined;
      const started: Flight = {
        startedAt: this.now(),
        promise: this.read(target, key).finally(() => {
          if (this.flights.get(key) === started) this.flights.delete(key);
        }),
      };
      this.flights.set(key, started);
      return started.promise;
    }
  }

  private recorded(key: string): RecordedRepository | undefined {
    const held = this.kept.get(key);
    if (held) return held;
    const stored = this.options.store?.read(key);
    if (!stored) return undefined;
    try {
      const loaded = JSON.parse(stored.snapshot) as RecordedRepository;
      this.kept.set(key, loaded);
      return loaded;
    } catch {
      return undefined;
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private async read(target: PullReadTarget, key: string): Promise<RecordedRepository | undefined> {
    const readAt = this.now();
    try {
      const token = await target.token();
      // i18n-exempt: a reason in the app's own log, never shown to a person
      if (!token) return this.failed(key, "no sign-in");
      const pulls: RecordedPull[] = [];
      let defaultBranch: RecordedRepository["defaultBranch"] = null;
      let after: string | null = null;
      let complete = true;
      for (let page = 0; ; page++) {
        const response = await fetchWithin(
          this.options.fetch,
          REQUEST_TIMEOUT_MS,
          "GitHub",
          target.graphqlUrl,
          {
            method: "POST",
            // i18n-exempt: protocol text for GitHub, never shown to a person
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: "application/vnd.github+json",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              query: PULL_SNAPSHOT_QUERY,
              variables: { owner: target.owner, name: target.name, first: PULL_PAGE_SIZE, after },
            }),
            ...requestAbort(),
          },
        );
        if (response.status === 401) {
          target.onSignInRejected?.();
          // i18n-exempt: a reason in the app's own log, never shown to a person
          return this.failed(key, "GitHub answered 401");
        }
        // i18n-exempt: a reason in the app's own log, never shown to a person
        if (!response.ok) return this.failed(key, `GitHub answered ${response.status}`);
        const read = parsePullPage(await response.json());
        if ("problem" in read) return this.failed(key, read.problem);
        this.options.points?.(target.host, read.cost);
        pulls.push(...read.pulls);
        if (page === 0) defaultBranch = read.defaultBranch;
        if (read.more === null) break;
        if (page + 1 >= MAX_PULL_PAGES) {
          complete = false;
          break;
        }
        after = read.more;
      }
      const record: RecordedRepository = { readAt, complete, defaultBranch, pulls };
      this.kept.set(key, record);
      this.failedAt.delete(key);
      this.options.store?.write(key, readAt, JSON.stringify(record));
      return record;
    } catch (caught) {
      return this.failed(key, caught instanceof Error ? caught.message : String(caught));
    }
  }

  private failed(key: string, why: string): undefined {
    this.failedAt.set(key, this.now());
    // i18n-exempt: a reason in the app's own log, never shown to a person
    this.options.warn?.(`could not read ${key}'s pull requests in one request: ${why}`);
    return undefined;
  }
}

function keyOf(target: PullReadTarget): string {
  return `${target.host}/${target.owner}/${target.name}`.toLowerCase();
}
