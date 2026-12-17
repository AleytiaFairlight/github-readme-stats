import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import "@testing-library/jest-dom";
import axios from "axios";
import MockAdapter from "axios-mock-adapter";
import { fetchAllBranchCommits } from "../src/fetchers/stats.js";

const mock = new MockAdapter(axios);
const graphqlUrl = "https://api.github.com/graphql";
const searchUrl = "https://api.github.com/search/commits?q=author:anuraghazra";

let walkRequests;
let searchRequests;
let commitsRequests;
let graphqlRequests;

const reposPage = (names, hasNextPage = false) => ({
  data: {
    user: {
      repositories: {
        nodes: names.map((nameWithOwner) => ({ nameWithOwner })),
        pageInfo: {
          hasNextPage,
          endCursor: hasNextPage ? "cursor" : null,
        },
      },
    },
  },
});

const mockSearchFallback = (total_count) => {
  mock.onGet(searchUrl).reply(() => {
    searchRequests++;
    return [200, { total_count }];
  });
};

beforeEach(() => {
  walkRequests = 0;
  searchRequests = 0;
  commitsRequests = 0;
  graphqlRequests = 0;
});

afterEach(() => {
  mock.reset();
});

describe("Test fetchAllBranchCommits request caps", () => {
  it("counts distinct commits across branches when within caps", async () => {
    mock.onPost(graphqlUrl).reply(200, reposPage(["owner/repo"]));
    mock.onGet(/\/repos\/owner\/repo\/branches/).reply(() => {
      walkRequests++;
      return [200, [{ name: "main" }, { name: "feature" }]];
    });
    mock.onGet(/\/repos\/owner\/repo\/commits/).reply((cfg) => {
      walkRequests++;
      commitsRequests++;
      return [
        200,
        cfg.url.includes("sha=feature")
          ? [{ sha: "b" }, { sha: "c" }]
          : [{ sha: "a" }, { sha: "b" }],
      ];
    });
    mockSearchFallback(999);

    const res = await fetchAllBranchCommits({ login: "anuraghazra" }, "token");

    expect(res.data.total_count).toBe(3);
    expect(walkRequests).toBe(3);
    expect(searchRequests).toBe(0);
  });

  it("stops at the total request budget and falls back to commit search", async () => {
    // 60 repos x (1 branch-list + 1 commit-list) would need 120 REST
    // requests; the walk must stop at MAX_COMMIT_FETCH_REQUESTS (100).
    const repos = Array.from({ length: 60 }, (_, i) => `owner/repo-${i}`);
    mock.onPost(graphqlUrl).reply(200, reposPage(repos));
    mock.onGet(/\/branches\?per_page=100/).reply(() => {
      walkRequests++;
      return [200, [{ name: "main" }]];
    });
    mock.onGet(/\/repos\/owner\/repo-\d+\/commits\?/).reply(() => {
      walkRequests++;
      commitsRequests++;
      return [200, [{ sha: "only" }]];
    });
    mockSearchFallback(777);

    const res = await fetchAllBranchCommits({ login: "anuraghazra" }, "token");

    expect(res.data.total_count).toBe(777);
    expect(walkRequests).toBe(100);
    expect(searchRequests).toBe(1);
  });

  it("stops at the per-listing page cap and falls back to commit search", async () => {
    mock.onPost(graphqlUrl).reply(200, reposPage(["owner/repo"]));
    mock.onGet(/\/repos\/owner\/repo\/branches/).reply(() => {
      walkRequests++;
      return [200, [{ name: "main" }]];
    });
    // Every commits page links to a further page; only
    // MAX_PAGES_PER_LISTING (10) pages may be fetched.
    mock.onGet(/\/repos\/owner\/repo\/commits/).reply(() => {
      walkRequests++;
      commitsRequests++;
      return [
        200,
        [{ sha: `sha-${commitsRequests}` }],
        {
          link: '<https://api.github.com/repos/owner/repo/commits?per_page=100&page=2>; rel="next"',
        },
      ];
    });
    mockSearchFallback(555);

    const res = await fetchAllBranchCommits({ login: "anuraghazra" }, "token");

    expect(res.data.total_count).toBe(555);
    expect(commitsRequests).toBe(10);
    expect(walkRequests).toBeLessThanOrEqual(100);
    expect(searchRequests).toBe(1);
  });

  it("caps branches walked per repository and falls back to commit search", async () => {
    mock.onPost(graphqlUrl).reply(200, reposPage(["owner/repo"]));
    mock.onGet(/\/repos\/owner\/repo\/branches/).reply(() => {
      walkRequests++;
      return [
        200,
        Array.from({ length: 51 }, (_, i) => ({ name: `branch-${i}` })),
      ];
    });
    mock.onGet(/\/repos\/owner\/repo\/commits/).reply(() => {
      walkRequests++;
      commitsRequests++;
      return [200, [{ sha: "only" }]];
    });
    mockSearchFallback(888);

    const res = await fetchAllBranchCommits({ login: "anuraghazra" }, "token");

    expect(res.data.total_count).toBe(888);
    expect(commitsRequests).toBe(0);
    expect(searchRequests).toBe(1);
  });

  it("caps repository listing pages and falls back to commit search", async () => {
    mock.onPost(graphqlUrl).reply(() => {
      graphqlRequests++;
      return [200, reposPage([`owner/repo-${graphqlRequests}`], true)];
    });
    mockSearchFallback(4242);

    const res = await fetchAllBranchCommits({ login: "anuraghazra" }, "token");

    expect(res.data.total_count).toBe(4242);
    // MAX_REPO_PAGES (10) GraphQL listing pages, then no REST walk at all.
    expect(graphqlRequests).toBe(10);
    expect(walkRequests).toBe(0);
    expect(searchRequests).toBe(1);
  });
});
