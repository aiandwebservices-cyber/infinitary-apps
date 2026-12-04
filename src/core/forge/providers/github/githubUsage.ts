/**
 * What the app spends of each GitHub sign-in's allowance, counted over the
 * last hour (docs/forge.md, "Recorded reads"): REST calls, GraphQL calls and
 * GraphQL points, where Settings, Integrations shows sign-in health. The
 * count sits below the conditional-read store, so a read GitHub answered
 * `304` still counts as the call it was; it is kept in memory by minute, so
 * a restart starts it again.
 */

export type GitHubHourlyUsage = {
  restCalls: number;
  graphqlCalls: number;
  graphqlPoints: number;
};

const MINUTE_MS = 60_000;
const HOUR_MINUTES = 60;

type Bucket = GitHubHourlyUsage & { minute: number };

const empty = (): GitHubHourlyUsage => ({ restCalls: 0, graphqlCalls: 0, graphqlPoints: 0 });

export class GitHubUsageCounter {
  private readonly buckets = new Map<string, Bucket[]>();

  constructor(
    private readonly options: {
      /** The forge host a request's address belongs to, or undefined for an address that is not an API call. */
      hostOf: (url: string) => string | undefined;
      now?: () => number;
    },
  ) {}

  /** The fetch that counts each request it sends, then sends it. */
  counting(inner: typeof fetch): typeof fetch {
    const counted = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);
      const host = this.options.hostOf(url);
      if (host !== undefined) {
        const graphql = new URL(url).pathname.endsWith("/graphql");
        this.bucket(host)[graphql ? "graphqlCalls" : "restCalls"] += 1;
      }
      return inner(input, init);
    };
    return counted as typeof fetch;
  }

  /** Points a GraphQL answer said it cost, added to the host's hour. */
  addPoints(host: string, points: number): void {
    this.bucket(host).graphqlPoints += points;
  }

  /** The host's last hour. */
  hourly(host: string): GitHubHourlyUsage {
    const since = this.minute() - HOUR_MINUTES + 1;
    const total = empty();
    for (const bucket of this.buckets.get(host) ?? []) {
      if (bucket.minute < since) continue;
      total.restCalls += bucket.restCalls;
      total.graphqlCalls += bucket.graphqlCalls;
      total.graphqlPoints += bucket.graphqlPoints;
    }
    return total;
  }

  private minute(): number {
    return Math.floor((this.options.now?.() ?? Date.now()) / MINUTE_MS);
  }

  private bucket(host: string): Bucket {
    const minute = this.minute();
    let list = this.buckets.get(host);
    if (!list) {
      list = [];
      this.buckets.set(host, list);
    }
    const last = list[list.length - 1];
    if (last && last.minute === minute) return last;
    while (list.length > 0 && (list[0] as Bucket).minute < minute - HOUR_MINUTES + 1) list.shift();
    const next: Bucket = { minute, ...empty() };
    list.push(next);
    return next;
  }
}
