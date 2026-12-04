import { describe, expect, it } from "vitest";
import { conditionalGets } from "./conditionalGets";
import { GitHubUsageCounter } from "./githubUsage";
import { PullReads } from "./pullReads";

/**
 * "Show an hourly count of REST calls and GraphQL points per sign-in where
 * sign-in health is shown" (the task's goal): the count is of the requests
 * the app sent, by the host each belongs to, over the last hour.
 */

const MINUTE = 60_000;

function counterAt(clock: { at: number }) {
  return new GitHubUsageCounter({
    hostOf: (url) =>
      new URL(url).origin === "https://api.github.com"
        ? "github.com"
        : new URL(url).origin === "https://ghe.example.com"
          ? "ghe.example.com"
          : undefined,
    now: () => clock.at,
  });
}

const ok = (async () => new Response("{}")) as unknown as typeof fetch;

describe("the hourly count of what the app spends of a sign-in's allowance", () => {
  it("counts REST and GraphQL calls apart, for the host each belongs to", async () => {
    const clock = { at: 10 * MINUTE };
    const counter = counterAt(clock);
    const send = counter.counting(ok);
    await send("https://api.github.com/repos/acme/widgets/pulls/7");
    await send("https://api.github.com/repos/acme/widgets/commits/abc/status");
    await send("https://api.github.com/graphql", { method: "POST" });
    await send("https://ghe.example.com/api/v3/user");
    // Not an API call to a host the app signs in to.
    await send("https://example.org/anything");
    counter.addPoints("github.com", 3);
    expect(counter.hourly("github.com")).toEqual({
      restCalls: 2,
      graphqlCalls: 1,
      graphqlPoints: 3,
    });
    expect(counter.hourly("ghe.example.com")).toEqual({
      restCalls: 1,
      graphqlCalls: 0,
      graphqlPoints: 0,
    });
  });

  it("drops a minute once it is an hour old", async () => {
    const clock = { at: 0 };
    const counter = counterAt(clock);
    const send = counter.counting(ok);
    await send("https://api.github.com/user");
    clock.at = 30 * MINUTE;
    await send("https://api.github.com/user");
    await send("https://api.github.com/user");
    clock.at = 59 * MINUTE + 59_000;
    expect(counter.hourly("github.com").restCalls).toBe(3);
    clock.at = 60 * MINUTE;
    expect(counter.hourly("github.com").restCalls).toBe(2);
    clock.at = 90 * MINUTE;
    expect(counter.hourly("github.com").restCalls).toBe(0);
  });

  it("still sends the request it counts, with the same answer", async () => {
    const counter = counterAt({ at: 0 });
    const answer = new Response("hello", { status: 200 });
    const seen: string[] = [];
    const send = counter.counting((async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return answer;
    }) as typeof fetch);
    expect(await send("https://api.github.com/user")).toBe(answer);
    expect(seen).toEqual(["https://api.github.com/user"]);
  });

  it("counts a read GitHub answered 304 as the call it was, though the caller sees a 200", async () => {
    const counter = counterAt({ at: 0 });
    const sent: (string | null)[] = [];
    const github = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const tag = new Headers(init?.headers).get("if-none-match");
      sent.push(tag);
      return tag === '"v1"'
        ? new Response(null, { status: 304 })
        : new Response('{"number":7}', {
            headers: { etag: '"v1"', "content-type": "application/json" },
          });
    }) as typeof fetch;
    const read = conditionalGets(counter.counting(github));
    const init = { headers: { Authorization: "Bearer sign-in" } };
    const url = "https://api.github.com/repos/acme/widgets/pulls/7";
    const first = await read(url, init);
    const second = await read(url, init);
    expect(sent).toEqual([null, '"v1"']);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await second.json()).toEqual({ number: 7 });
    expect(counter.hourly("github.com").restCalls).toBe(2);
  });

  it("counts a GraphQL answer that names no cost as one call and one point", async () => {
    const counter = counterAt({ at: 0 });
    const answer = {
      data: {
        repository: {
          defaultBranchRef: null,
          pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
        },
      },
    };
    const hub = new PullReads({
      fetch: counter.counting((async () => Response.json(answer)) as unknown as typeof fetch),
      points: (host, points) => counter.addPoints(host, points),
    });
    const record = await hub.repository(
      {
        host: "github.com",
        owner: "acme",
        name: "widgets",
        graphqlUrl: "https://api.github.com/graphql",
        token: async () => "sign-in",
      },
      "quiet",
    );
    expect(record?.pulls).toEqual([]);
    expect(counter.hourly("github.com")).toEqual({
      restCalls: 0,
      graphqlCalls: 1,
      graphqlPoints: 1,
    });
  });
});
