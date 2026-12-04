import { z } from "zod";

/**
 * One repository's open pull requests and its default branch, as one
 * GraphQL read answers them (docs/forge.md, "Recorded reads"): each pull
 * request's head, its mergeable and auto-merge state, and every check
 * context on its head commit with name, status, conclusion and start and
 * finish times. The check watch, check_change and the merge wake read this
 * record in place of the three REST reads a head's checks cost.
 */

/** Pull requests a page reads; a repository with more takes a page each, up to `MAX_PULL_PAGES`. */
export const PULL_PAGE_SIZE = 50;
export const MAX_PULL_PAGES = 4;
/** GitHub's most contexts or suites one connection page returns. */
const CONNECTION_PAGE = 100;

const CHECKS = `
  oid
  statusCheckRollup {
    contexts(first: ${CONNECTION_PAGE}) {
      pageInfo { hasNextPage }
      nodes {
        __typename
        ... on CheckRun {
          databaseId
          name
          status
          conclusion
          startedAt
          completedAt
          checkSuite { databaseId }
        }
        ... on StatusContext {
          context
          state
          description
          targetUrl
          createdAt
        }
      }
    }
  }
  checkSuites(first: ${CONNECTION_PAGE}) {
    pageInfo { hasNextPage }
    nodes {
      databaseId
      status
      app { slug }
      branch { name }
      workflowRun {
        databaseId
        runNumber
        event
        createdAt
        file { path }
        workflow { databaseId name }
      }
    }
  }`;

export const PULL_SNAPSHOT_QUERY = `query OpenPulls($owner: String!, $name: String!, $first: Int!, $after: String) {
  rateLimit { cost remaining resetAt }
  repository(owner: $owner, name: $name) {
    defaultBranchRef {
      name
      target { ... on Commit { ${CHECKS} } }
    }
    pullRequests(states: OPEN, first: $first, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        url
        isDraft
        updatedAt
        baseRefName
        headRefName
        headRefOid
        mergeable
        mergeStateStatus
        maintainerCanModify
        headRepository { nameWithOwner databaseId }
        autoMergeRequest { mergeMethod enabledAt }
        commits(last: 1) { nodes { commit { ${CHECKS} } } }
      }
    }
  }
}`;

const nullable = <T extends z.ZodTypeAny>(schema: T) => schema.nullish();

const contextSchema = z.discriminatedUnion("__typename", [
  z.object({
    __typename: z.literal("CheckRun"),
    databaseId: z.number(),
    name: z.string(),
    status: z.string(),
    conclusion: nullable(z.string()),
    startedAt: nullable(z.string()),
    completedAt: nullable(z.string()),
    checkSuite: nullable(z.object({ databaseId: z.number() })),
  }),
  z.object({
    __typename: z.literal("StatusContext"),
    context: z.string(),
    state: z.string(),
    description: nullable(z.string()),
    targetUrl: nullable(z.string()),
    createdAt: nullable(z.string()),
  }),
]);

const suiteSchema = z.object({
  databaseId: z.number(),
  status: z.string(),
  app: nullable(z.object({ slug: z.string() })),
  branch: nullable(z.object({ name: z.string() })),
  workflowRun: nullable(
    z.object({
      databaseId: z.number(),
      runNumber: z.number(),
      event: z.string(),
      createdAt: nullable(z.string()),
      file: nullable(z.object({ path: z.string() })),
      workflow: z.object({ databaseId: z.number(), name: z.string() }),
    }),
  ),
});

const commitSchema = z.object({
  oid: z.string(),
  statusCheckRollup: nullable(
    z.object({
      contexts: z.object({
        pageInfo: z.object({ hasNextPage: z.boolean() }),
        // A context type this app does not read (a future kind) is kept out, never failing the read.
        nodes: z.array(z.unknown()),
      }),
    }),
  ),
  checkSuites: z.object({
    pageInfo: z.object({ hasNextPage: z.boolean() }),
    nodes: z.array(z.unknown()),
  }),
});

const pullSchema = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  isDraft: z.boolean(),
  updatedAt: nullable(z.string()),
  baseRefName: z.string(),
  headRefName: z.string(),
  headRefOid: z.string(),
  mergeable: nullable(z.string()),
  mergeStateStatus: nullable(z.string()),
  maintainerCanModify: nullable(z.boolean()),
  headRepository: nullable(
    z.object({ nameWithOwner: z.string(), databaseId: nullable(z.number()) }),
  ),
  autoMergeRequest: nullable(
    z.object({ mergeMethod: z.string(), enabledAt: nullable(z.string()) }),
  ),
  commits: z.object({ nodes: z.array(z.object({ commit: commitSchema })) }),
});

const pageSchema = z.object({
  data: z
    .object({
      rateLimit: nullable(z.object({ cost: z.number() })),
      repository: nullable(
        z.object({
          defaultBranchRef: nullable(z.object({ name: z.string(), target: nullable(z.unknown()) })),
          pullRequests: z.object({
            pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: nullable(z.string()) }),
            nodes: z.array(z.unknown()),
          }),
        }),
      ),
    })
    .nullish(),
  errors: z
    .array(z.object({ type: z.string().optional(), message: z.string().optional() }))
    .optional(),
});

/** One check context as the record keeps it: a check run or a commit status. */
export type RecordedContext =
  | {
      kind: "run";
      id: number;
      name: string;
      status: string;
      conclusion: string | null;
      startedAt: string | null;
      completedAt: string | null;
      suite: number | null;
    }
  | {
      kind: "status";
      context: string;
      state: string;
      description: string | null;
      url: string | null;
      createdAt: string | null;
    };

/** A check suite, and the workflow run it belongs to when GitHub Actions made it. */
export type RecordedSuite = {
  id: number;
  status: string;
  app: string | null;
  branch: string | null;
  run: {
    id: number;
    number: number;
    event: string;
    createdAt: string | null;
    path: string | null;
    workflow: number;
    name: string;
  } | null;
};

/** The checks on one commit; `complete` is false when a list ran past its page. */
export type RecordedChecks = {
  sha: string;
  contexts: RecordedContext[];
  suites: RecordedSuite[];
  complete: boolean;
};

export type RecordedPull = {
  number: number;
  title: string;
  url: string;
  draft: boolean;
  updatedAt: string | null;
  base: string;
  branch: string;
  headSha: string;
  headRepo: string | null;
  headRepoId: number | null;
  maintainerCanModify: boolean;
  /** GitHub's own words: MERGEABLE, CONFLICTING or UNKNOWN. */
  mergeable: string | null;
  /** GitHub's own words: CLEAN, UNSTABLE, DIRTY, BEHIND, BLOCKED, DRAFT, HAS_HOOKS or UNKNOWN. */
  mergeState: string | null;
  autoMerge: { method: string; enabledAt: string | null } | null;
  /** The checks on the head commit, when the pull request's newest commit is its head. */
  checks: RecordedChecks | null;
};

export type RecordedRepository = {
  /** When this read was sent, in epoch milliseconds. */
  readAt: number;
  /** False when the repository had more open pull requests than the read followed. */
  complete: boolean;
  defaultBranch: { name: string; checks: RecordedChecks } | null;
  pulls: RecordedPull[];
};

function checksOf(commit: z.infer<typeof commitSchema>): RecordedChecks {
  const raw = commit.statusCheckRollup?.contexts.nodes ?? [];
  const contexts: RecordedContext[] = [];
  for (const node of raw) {
    const parsed = contextSchema.safeParse(node);
    if (!parsed.success) continue;
    const item = parsed.data;
    contexts.push(
      item.__typename === "CheckRun"
        ? {
            kind: "run",
            id: item.databaseId,
            name: item.name,
            status: item.status,
            conclusion: item.conclusion ?? null,
            startedAt: item.startedAt ?? null,
            completedAt: item.completedAt ?? null,
            suite: item.checkSuite?.databaseId ?? null,
          }
        : {
            kind: "status",
            context: item.context,
            state: item.state,
            description: item.description ?? null,
            url: item.targetUrl ?? null,
            createdAt: item.createdAt ?? null,
          },
    );
  }
  const suites: RecordedSuite[] = [];
  for (const node of commit.checkSuites.nodes) {
    const parsed = suiteSchema.safeParse(node);
    if (!parsed.success) continue;
    const suite = parsed.data;
    suites.push({
      id: suite.databaseId,
      status: suite.status,
      app: suite.app?.slug ?? null,
      branch: suite.branch?.name ?? null,
      run: suite.workflowRun
        ? {
            id: suite.workflowRun.databaseId,
            number: suite.workflowRun.runNumber,
            event: suite.workflowRun.event,
            createdAt: suite.workflowRun.createdAt ?? null,
            path: suite.workflowRun.file?.path ?? null,
            workflow: suite.workflowRun.workflow.databaseId,
            name: suite.workflowRun.workflow.name,
          }
        : null,
    });
  }
  return {
    sha: commit.oid,
    contexts,
    suites,
    // A context or a suite the schema could not read would leave a check out of the record.
    complete:
      !(commit.statusCheckRollup?.contexts.pageInfo.hasNextPage ?? false) &&
      !commit.checkSuites.pageInfo.hasNextPage &&
      contexts.length === raw.length &&
      suites.length === commit.checkSuites.nodes.length,
  };
}

/** What one page of the read held: its pull requests, the default branch (first page only) and its cost. */
export type PulledPage = {
  pulls: RecordedPull[];
  defaultBranch: RecordedRepository["defaultBranch"];
  more: string | null;
  cost: number;
};

/**
 * The page a GraphQL answer holds, or why it holds none. A page GitHub
 * answered with errors holds nothing: a partial record could read an open
 * pull request as closed.
 */
export function parsePullPage(body: unknown): PulledPage | { problem: string } {
  const page = pageSchema.safeParse(body);
  // i18n-exempt: a reason in the app's own log, never shown to a person
  if (!page.success) return { problem: "GitHub's pull request read had an unexpected shape" };
  const { data, errors } = page.data;
  if (errors?.length)
    // i18n-exempt: a reason in the app's own log, never shown to a person
    return { problem: errors.map((error) => error.message ?? error.type ?? "an error").join("; ") };
  const repository = data?.repository;
  // i18n-exempt: a reason in the app's own log, never shown to a person
  if (!repository) return { problem: "GitHub found no such repository" };
  const pulls: RecordedPull[] = [];
  for (const node of repository.pullRequests.nodes) {
    const parsed = pullSchema.safeParse(node);
    // i18n-exempt: a reason in the app's own log, never shown to a person
    if (!parsed.success) return { problem: "GitHub's pull request read had an unexpected shape" };
    const pull = parsed.data;
    const newest = pull.commits.nodes[0]?.commit;
    pulls.push({
      number: pull.number,
      title: pull.title,
      url: pull.url,
      draft: pull.isDraft,
      updatedAt: pull.updatedAt ?? null,
      base: pull.baseRefName,
      branch: pull.headRefName,
      headSha: pull.headRefOid,
      headRepo: pull.headRepository?.nameWithOwner ?? null,
      headRepoId: pull.headRepository?.databaseId ?? null,
      maintainerCanModify: pull.maintainerCanModify === true,
      mergeable: pull.mergeable ?? null,
      mergeState: pull.mergeStateStatus ?? null,
      autoMerge: pull.autoMergeRequest
        ? {
            method: pull.autoMergeRequest.mergeMethod,
            enabledAt: pull.autoMergeRequest.enabledAt ?? null,
          }
        : null,
      // Only the head's own commit speaks for the head: a lag between the two reads as no record.
      checks: newest && newest.oid === pull.headRefOid ? checksOf(newest) : null,
    });
  }
  let defaultBranch: RecordedRepository["defaultBranch"] = null;
  const ref = repository.defaultBranchRef;
  if (ref) {
    const commit = commitSchema.safeParse(ref.target);
    if (commit.success) defaultBranch = { name: ref.name, checks: checksOf(commit.data) };
  }
  const info = repository.pullRequests.pageInfo;
  return {
    pulls,
    defaultBranch,
    more: info.hasNextPage ? (info.endCursor ?? null) : null,
    cost: data?.rateLimit?.cost ?? 1,
  };
}

/** A GraphQL enum in the REST API's lower case ("IN_PROGRESS" to "in_progress"). */
export const restWord = (word: string): string => word.toLowerCase();
