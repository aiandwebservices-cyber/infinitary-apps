import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PULL_SNAPSHOT_QUERY } from "../../src/core/forge/providers/github/pullSnapshot";

/**
 * A local twin of the parts of GitHub's API that reading a repository's open
 * pull requests and their checks uses (docs/testing.md, "Digital twins"):
 * the REST routes the app read checks with before (a pull request, its head
 * commit's check runs, commit statuses and workflow runs, the repository and
 * the default branch's head) and the one GraphQL read of every open pull
 * request that replaced them. Both are answers drawn from the same facts,
 * so a test sees what the app reads either way, and every request is logged
 * with its route for the test to count.
 *
 * What it keeps from GitHub: a sign-in is a bearer token it checks on every
 * call; a GraphQL call costs points by GitHub's rule (one point for every
 * hundred nodes asked, at least one, an estimate by GitHub's published
 * rule); a pull request's checks are those of
 * its newest commit; a check run belongs to a check suite, a suite to the
 * workflow run Actions made it for; a pull request's runs name it only for
 * the `pull_request` events. What it does not keep: GraphQL's field
 * selection (it answers every field the app's query names, and refuses a
 * query that is not the app's own), so the query itself is proved against
 * GitHub's published schema separately.
 */

export type TwinRun = {
  id: number;
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion?: "success" | "failure" | "cancelled" | "skipped" | "neutral" | "timed_out";
  startedAt?: string;
  completedAt?: string;
  suite: number;
};

export type TwinSuite = {
  id: number;
  status: "queued" | "in_progress" | "completed";
  /** The app that made the suite: `github-actions` for a workflow run. */
  app: string;
  /** Present for a suite Actions made. */
  run?: { id: number; number: number; event: string; workflow: number; name: string; path: string };
  branch: string;
  createdAt?: string;
};

export type TwinStatus = {
  context: string;
  state: "success" | "failure" | "error" | "pending";
  description?: string;
  url?: string;
  createdAt: string;
  updatedAt: string;
};

export type TwinCommit = { runs: TwinRun[]; suites: TwinSuite[]; statuses: TwinStatus[] };

export type TwinPull = {
  number: number;
  title: string;
  body?: string;
  branch: string;
  base: string;
  head: string;
  draft?: boolean;
  /** The repository the branch is in, when it is not the project's own. */
  fork?: { fullName: string; id: number };
  mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  mergeState?: string;
  autoMerge?: { method: string };
  updatedAt?: string;
  state?: "open" | "closed";
  merged?: boolean;
};

export type TwinCall = { kind: "rest" | "graphql"; method: string; route: string; points?: number };

export class GitHubTwin {
  readonly pulls: TwinPull[] = [];
  readonly commits = new Map<string, TwinCommit>();
  readonly calls: TwinCall[] = [];
  defaultBranch = "main";
  /** Refuse every GraphQL call with this status until cleared; REST keeps answering. */
  graphqlRefusal: number | undefined;
  /** Answer GraphQL with data and an `errors` list, as GitHub does when a node it could not resolve is left out. */
  graphqlPartial = false;
  private readonly server: Server;
  private nextId = 1000;

  private constructor(
    readonly owner: string,
    readonly name: string,
    readonly token: string,
    server: Server,
  ) {
    this.server = server;
  }

  static async start(
    options: { owner?: string; name?: string; token?: string } = {},
  ): Promise<GitHubTwin> {
    const holder: { twin?: GitHubTwin } = {};
    const server = createServer((request, response) => {
      void holder.twin?.answer(request, response);
    });
    // A stalled worker must not meet a connection the server closed by the wall clock (docs/test-cohorts.md, "Budgets").
    server.keepAliveTimeout = 0;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const twin = new GitHubTwin(
      options.owner ?? "acme",
      options.name ?? "widgets",
      options.token ?? "twin-token",
      server,
    );
    holder.twin = twin;
    return twin;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  get fullName(): string {
    return `${this.owner}/${this.name}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  id(): number {
    return ++this.nextId;
  }

  commit(sha: string): TwinCommit {
    let commit = this.commits.get(sha);
    if (!commit) {
      commit = { runs: [], suites: [], statuses: [] };
      this.commits.set(sha, commit);
    }
    return commit;
  }

  /** One workflow run on a commit with its check runs: the shape one Actions workflow leaves. */
  workflowRun(
    sha: string,
    input: {
      workflow: string;
      event?: string;
      number?: number;
      branch: string;
      status: TwinSuite["status"];
      jobs: (Omit<TwinRun, "id" | "suite" | "status"> & {
        status?: TwinRun["status"];
        id?: number;
      })[];
    },
  ): TwinSuite {
    const commit = this.commit(sha);
    const suite: TwinSuite = {
      id: this.id(),
      status: input.status,
      app: "github-actions",
      branch: input.branch,
      createdAt: "2026-12-04T10:00:00Z",
      run: {
        id: this.id(),
        number: input.number ?? 1,
        event: input.event ?? "pull_request",
        workflow: input.workflow.length * 7 + 100,
        name: input.workflow,
        path: `.github/workflows/${input.workflow.toLowerCase()}.yml`,
      },
    };
    commit.suites.push(suite);
    for (const job of input.jobs) {
      commit.runs.push({
        ...job,
        id: job.id ?? this.id(),
        status: job.status ?? (job.conclusion ? "completed" : "in_progress"),
        suite: suite.id,
      });
    }
    return suite;
  }

  /** The counts a test reads. */
  count(): { rest: number; graphql: number; points: number } {
    return {
      rest: this.calls.filter((call) => call.kind === "rest").length,
      graphql: this.calls.filter((call) => call.kind === "graphql").length,
      points: this.calls.reduce((sum, call) => sum + (call.points ?? 0), 0),
    };
  }

  private open(): TwinPull[] {
    return this.pulls.filter((pull) => (pull.state ?? "open") === "open");
  }

  private async answer(
    request: IncomingMessage,
    response: import("node:http").ServerResponse,
  ): Promise<void> {
    const method = request.method ?? "GET";
    const url = new URL(request.url ?? "/", this.url);
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.headers.authorization !== `Bearer ${this.token}`) {
      this.calls.push({ kind: "rest", method, route: url.pathname });
      return send(401, { message: "Bad credentials" });
    }
    if (method === "POST" && url.pathname === "/graphql") {
      let text = "";
      for await (const chunk of request) text += String(chunk);
      return this.graphql(text, send);
    }
    const route = `${method} ${url.pathname.replace(/[0-9a-f]{40}/g, ":sha").replace(/\/pulls\/\d+$/, "/pulls/:n")}`;
    this.calls.push({ kind: "rest", method, route });
    const repo = `/repos/${this.owner}/${this.name}`;
    if (method !== "GET" || !url.pathname.startsWith(repo))
      return send(404, { message: "Not Found" });
    const rest = url.pathname.slice(repo.length);
    if (rest === "") return send(200, { default_branch: this.defaultBranch });
    if (rest === `/git/ref/heads/${this.defaultBranch}`)
      return send(200, { object: { type: "commit", sha: this.defaultHead() } });
    if (rest === "/pulls") {
      const head = url.searchParams.get("head") ?? "";
      const [owner, branch] = head.split(":");
      const found = this.open().filter(
        (pull) =>
          pull.branch === branch && (pull.fork?.fullName.split("/")[0] ?? this.owner) === owner,
      );
      return send(
        200,
        found.map((pull) => this.pullJson(pull)),
      );
    }
    const pullRead = /^\/pulls\/(\d+)$/.exec(rest);
    if (pullRead) {
      const pull = this.pulls.find((item) => item.number === Number(pullRead[1]));
      return pull ? send(200, this.pullJson(pull)) : send(404, { message: "Not Found" });
    }
    const commitRead = /^\/commits\/([0-9a-f]+)\/(check-runs|status)$/.exec(rest);
    if (commitRead) {
      const commit = this.commit(commitRead[1] as string);
      if (commitRead[2] === "status")
        return send(200, {
          total_count: commit.statuses.length,
          statuses: commit.statuses.map((status) => ({
            context: status.context,
            state: status.state,
            description: status.description ?? null,
            target_url: status.url ?? null,
            created_at: status.createdAt,
            updated_at: status.updatedAt,
          })),
        });
      return send(200, {
        total_count: commit.runs.length,
        check_runs: commit.runs.map((run) =>
          this.checkRunJson(run, commit, commitRead[1] as string),
        ),
      });
    }
    if (rest === "/actions/runs") {
      const sha = url.searchParams.get("head_sha") ?? "";
      const commit = this.commit(sha);
      const runs = commit.suites.filter((suite) => suite.run);
      return send(200, {
        total_count: runs.length,
        workflow_runs: runs.map((suite) => this.workflowRunJson(suite, sha)),
      });
    }
    return send(404, { message: "Not Found" });
  }

  private defaultHead(): string {
    return "d".repeat(40);
  }

  private pullJson(pull: TwinPull) {
    const repo = pull.fork ?? { fullName: this.fullName, id: 1 };
    return {
      number: pull.number,
      html_url: `https://github.com/${this.fullName}/pull/${pull.number}`,
      title: pull.title,
      body: pull.body ?? "",
      draft: pull.draft === true,
      state: (pull.state ?? "open") === "open" ? "open" : "closed",
      merged: pull.merged === true,
      updated_at: pull.updatedAt ?? "2026-12-04T10:00:00Z",
      head: { ref: pull.branch, sha: pull.head, repo: { full_name: repo.fullName, id: repo.id } },
      base: { ref: pull.base },
      mergeable:
        pull.mergeable === "MERGEABLE" ? true : pull.mergeable === "CONFLICTING" ? false : null,
      mergeable_state: (pull.mergeState ?? "clean").toLowerCase(),
      maintainer_can_modify: false,
    };
  }

  private pullsFor(sha: string, branch: string) {
    return this.open()
      .filter((pull) => pull.head === sha && pull.branch === branch)
      .map((pull) => ({
        number: pull.number,
        head: {
          ref: pull.branch,
          sha: pull.head,
          repo: { full_name: (pull.fork ?? { fullName: this.fullName }).fullName },
        },
      }));
  }

  private checkRunJson(run: TwinRun, commit: TwinCommit, sha: string) {
    const suite = commit.suites.find((item) => item.id === run.suite);
    return {
      id: run.id,
      name: run.name,
      status: run.status,
      conclusion: run.conclusion ?? null,
      check_suite: { id: run.suite },
      app: { slug: suite?.app ?? "github-actions" },
      // GitHub names the pull requests of a run made for one (a `pull_request` event), never a push's.
      pull_requests: suite?.run?.event.startsWith("pull_request")
        ? this.pullsFor(sha, suite.branch)
        : [],
      started_at: run.startedAt ?? null,
      completed_at: run.completedAt ?? null,
    };
  }

  private workflowRunJson(suite: TwinSuite, sha: string) {
    const run = suite.run as NonNullable<TwinSuite["run"]>;
    const pull = this.open().find((item) => item.head === sha && item.branch === suite.branch);
    const repo = pull?.fork ?? { fullName: this.fullName, id: 1 };
    return {
      id: run.id,
      name: run.name,
      check_suite_id: suite.id,
      workflow_id: run.workflow,
      event: run.event,
      run_number: run.number,
      status: suite.status,
      conclusion: null,
      path: run.path,
      run_started_at: suite.createdAt ?? null,
      head_branch: suite.branch,
      head_repository: { id: repo.id, full_name: repo.fullName },
      pull_requests: run.event.startsWith("pull_request") ? this.pullsFor(sha, suite.branch) : [],
    };
  }

  private graphql(text: string, send: (status: number, body: unknown) => void): void {
    let body: { query?: string; variables?: { owner?: string; name?: string; first?: number } };
    try {
      body = JSON.parse(text);
    } catch {
      send(400, { message: "Problems parsing JSON" });
      return;
    }
    if (this.graphqlRefusal !== undefined) {
      this.calls.push({ kind: "graphql", method: "POST", route: "POST /graphql" });
      send(this.graphqlRefusal, { message: "refused" });
      return;
    }
    if (body.query !== PULL_SNAPSHOT_QUERY) {
      this.calls.push({ kind: "graphql", method: "POST", route: "POST /graphql" });
      send(200, {
        errors: [{ type: "UNKNOWN", message: "the twin answers only the app's own query" }],
      });
      return;
    }
    const { owner, name, first = 50 } = body.variables ?? {};
    if (owner !== this.owner || name !== this.name) {
      this.calls.push({ kind: "graphql", method: "POST", route: "POST /graphql" });
      send(200, {
        data: { repository: null },
        errors: [
          {
            type: "NOT_FOUND",
            message: `Could not resolve to a Repository with the name '${owner}/${name}'.`,
          },
        ],
      });
      return;
    }
    const pulls = this.open().slice(0, first);
    // GitHub's rule: one point for every hundred nodes the query could return, at least one.
    const nodes = 1 + pulls.length * (1 + 100 + 100) + 100 + 100;
    const points = Math.max(1, Math.round(nodes / 100));
    this.calls.push({ kind: "graphql", method: "POST", route: "POST /graphql", points });
    send(200, {
      data: {
        rateLimit: { cost: points, remaining: 4999, resetAt: "2026-12-04T11:00:00Z" },
        repository: {
          defaultBranchRef: {
            name: this.defaultBranch,
            target: this.commitNode(this.defaultHead(), this.defaultBranch),
          },
          pullRequests: {
            pageInfo: { hasNextPage: this.open().length > first, endCursor: null },
            nodes: pulls.map((pull) => this.pullNode(pull)),
          },
        },
      },
      ...(this.graphqlPartial
        ? { errors: [{ type: "RESOURCE_LIMITS_EXCEEDED", message: "a node was left out" }] }
        : {}),
    });
  }

  private pullNode(pull: TwinPull) {
    const repo = pull.fork ?? { fullName: this.fullName, id: 1 };
    return {
      number: pull.number,
      title: pull.title,
      url: `https://github.com/${this.fullName}/pull/${pull.number}`,
      isDraft: pull.draft === true,
      updatedAt: pull.updatedAt ?? "2026-12-04T10:00:00Z",
      baseRefName: pull.base,
      headRefName: pull.branch,
      headRefOid: pull.head,
      mergeable: pull.mergeable ?? "MERGEABLE",
      mergeStateStatus: (pull.mergeState ?? "clean").toUpperCase(),
      maintainerCanModify: false,
      headRepository: { nameWithOwner: repo.fullName, databaseId: repo.id },
      autoMergeRequest: pull.autoMerge
        ? { mergeMethod: pull.autoMerge.method, enabledAt: "2026-12-04T10:00:00Z" }
        : null,
      commits: { nodes: [{ commit: this.commitNode(pull.head, pull.branch) }] },
    };
  }

  private commitNode(sha: string, _branch: string) {
    const commit = this.commit(sha);
    const contexts = [
      ...commit.runs.map((run) => ({
        __typename: "CheckRun",
        databaseId: run.id,
        name: run.name,
        status: run.status.toUpperCase(),
        conclusion: run.conclusion ? run.conclusion.toUpperCase() : null,
        startedAt: run.startedAt ?? null,
        completedAt: run.completedAt ?? null,
        checkSuite: { databaseId: run.suite },
      })),
      ...commit.statuses.map((status) => ({
        __typename: "StatusContext",
        context: status.context,
        state: status.state.toUpperCase(),
        description: status.description ?? null,
        targetUrl: status.url ?? null,
        createdAt: status.createdAt,
      })),
    ];
    return {
      oid: sha,
      statusCheckRollup: {
        // GitHub returns a connection a hundred at a time.
        contexts: {
          pageInfo: { hasNextPage: contexts.length > 100 },
          nodes: contexts.slice(0, 100),
        },
      },
      checkSuites: {
        pageInfo: { hasNextPage: false },
        nodes: commit.suites.map((suite) => ({
          databaseId: suite.id,
          status: suite.status.toUpperCase(),
          app: { slug: suite.app },
          branch: { name: suite.branch },
          workflowRun: suite.run
            ? {
                databaseId: suite.run.id,
                runNumber: suite.run.number,
                event: suite.run.event,
                createdAt: suite.createdAt ?? null,
                file: { path: suite.run.path },
                workflow: { databaseId: suite.run.workflow, name: suite.run.name },
              }
            : null,
        })),
      },
    };
  }
}
