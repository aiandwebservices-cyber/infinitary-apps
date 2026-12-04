import { describe, expect, it } from "vitest";
import { GitHubUsageCounter } from "./githubUsage";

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
});
