// @ts-check

import axios from "axios";
import * as dotenv from "dotenv";
import githubUsernameRegex from "github-username-regex";
import { calculateRank } from "../calculateRank.js";
import { retryer } from "../common/retryer.js";
import { logger } from "../common/log.js";
import { countAllBranchCommits, excludeRepositories } from "../common/envs.js";
import { CustomError, MissingParamError } from "../common/error.js";
import { wrapTextMultiline } from "../common/fmt.js";
import { request } from "../common/http.js";

dotenv.config();

// Hard caps for the opt-in all-branches commit walk (COUNT_ALL_BRANCH_COMMITS).
// `include_all_commits` is request-controlled on an unauthenticated endpoint
// and cache-busting query params can repeat the walk, so an unbounded walk
// lets anyone burn large numbers of PAT REST calls for a crafted username.
// These caps bound one stats fetch; hitting any cap falls back to the
// single-call commit search (`fetchTotalCommits`) instead of failing the card
// or returning a partial count.
// Total REST page requests (branch listings + commit listings) per walk.
// The search fallback adds at most one further request after a cap is hit.
const MAX_COMMIT_FETCH_REQUESTS = 100;
// Pages followed for a single list endpoint (branches, or commits on one
// branch). Requests use per_page=100, so this bounds one listing at 1000 items.
const MAX_PAGES_PER_LISTING = 10;
// Repositories whose branches are walked, and branches walked per repository.
const MAX_REPOS_WALKED = 100;
const MAX_BRANCHES_PER_REPO = 50;
// GraphQL pages used to list owned repositories (100 repositories per page),
// including pages that return no nodes.
const MAX_REPO_PAGES = 10;

// GraphQL queries.
const GRAPHQL_REPOS_FIELD = `
  repositories(first: 100, ownerAffiliations: OWNER, orderBy: {direction: DESC, field: STARGAZERS}, after: $after) {
    totalCount
    nodes {
      name
      stargazers {
        totalCount
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
`;

const GRAPHQL_REPOS_QUERY = `
  query userInfo($login: String!, $after: String) {
    user(login: $login) {
      ${GRAPHQL_REPOS_FIELD}
    }
  }
`;

const GRAPHQL_STATS_QUERY = `
  query userInfo($login: String!, $after: String, $includeMergedPullRequests: Boolean!, $includeDiscussions: Boolean!, $includeDiscussionsAnswers: Boolean!, $startTime: DateTime = null) {
    user(login: $login) {
      name
      login
      commits: contributionsCollection (from: $startTime) {
        totalCommitContributions,
      }
      reviews: contributionsCollection {
        totalPullRequestReviewContributions
      }
      repositoriesContributedTo(first: 1, contributionTypes: [COMMIT, ISSUE, PULL_REQUEST, REPOSITORY]) {
        totalCount
      }
      pullRequests(first: 1) {
        totalCount
      }
      mergedPullRequests: pullRequests(states: MERGED) @include(if: $includeMergedPullRequests) {
        totalCount
      }
      openIssues: issues(states: OPEN) {
        totalCount
      }
      closedIssues: issues(states: CLOSED) {
        totalCount
      }
      followers {
        totalCount
      }
      repositoryDiscussions @include(if: $includeDiscussions) {
        totalCount
      }
      repositoryDiscussionComments(onlyAnswers: true) @include(if: $includeDiscussionsAnswers) {
        totalCount
      }
      ${GRAPHQL_REPOS_FIELD}
    }
  }
`;

/**
 * Stats fetcher object.
 *
 * @param {object & { after: string | null }} variables Fetcher variables.
 * @param {string} token GitHub token.
 * @returns {Promise<import('axios').AxiosResponse>} Axios response.
 */
const fetcher = (variables, token) => {
  const query = variables.after ? GRAPHQL_REPOS_QUERY : GRAPHQL_STATS_QUERY;
  return request(
    {
      query,
      variables,
    },
    {
      Authorization: `bearer ${token}`,
    },
  );
};

/**
 * Fetch stats information for a given username.
 *
 * @param {object} variables Fetcher variables.
 * @param {string} variables.username GitHub username.
 * @param {boolean} variables.includeMergedPullRequests Include merged pull requests.
 * @param {boolean} variables.includeDiscussions Include discussions.
 * @param {boolean} variables.includeDiscussionsAnswers Include discussions answers.
 * @param {string|undefined} variables.startTime Time to start the count of total commits.
 * @returns {Promise<import('axios').AxiosResponse>} Axios response.
 *
 * @description This function supports multi-page fetching if the 'FETCH_MULTI_PAGE_STARS' environment variable is set to true.
 */
const statsFetcher = async ({
  username,
  includeMergedPullRequests,
  includeDiscussions,
  includeDiscussionsAnswers,
  startTime,
}) => {
  let stats;
  let hasNextPage = true;
  let endCursor = null;
  while (hasNextPage) {
    const variables = {
      login: username,
      first: 100,
      after: endCursor,
      includeMergedPullRequests,
      includeDiscussions,
      includeDiscussionsAnswers,
      startTime,
    };
    let res = await retryer(fetcher, variables);
    if (res.data.errors) {
      return res;
    }

    // Store stats data.
    const repoNodes = res.data.data.user.repositories.nodes;
    if (stats) {
      stats.data.data.user.repositories.nodes.push(...repoNodes);
    } else {
      stats = res;
    }

    // Disable multi page fetching on public Vercel instance due to rate limits.
    const repoNodesWithStars = repoNodes.filter(
      (node) => node.stargazers.totalCount !== 0,
    );
    hasNextPage =
      process.env.FETCH_MULTI_PAGE_STARS === "true" &&
      repoNodes.length === repoNodesWithStars.length &&
      res.data.data.user.repositories.pageInfo.hasNextPage;
    endCursor = res.data.data.user.repositories.pageInfo.endCursor;
  }

  return stats;
};

/**
 * Fetch total commits using the REST API.
 *
 * @param {object} variables Fetcher variables.
 * @param {string} token GitHub token.
 * @returns {Promise<import('axios').AxiosResponse>} Axios response.
 *
 * @see https://developer.github.com/v3/search/#search-commits
 */
const fetchTotalCommits = (variables, token) => {
  return axios({
    method: "get",
    url: `https://api.github.com/search/commits?q=author:${variables.login}`,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/vnd.github.cloak-preview",
      Authorization: `token ${token}`,
    },
  });
};

/**
 * Fetch up to a capped number of pages of a REST list endpoint.
 *
 * @param {string} url First page URL.
 * @param {string} token GitHub token.
 * @param {object} [options] Pagination caps.
 * @param {number} [options.maxPages] Maximum pages to fetch for this listing.
 * @param {{ remaining: number, exceeded: boolean }} [options.budget] Shared
 * request budget, mutated in place. `exceeded` is set when a cap stops the
 * walk before its `Link` chain ends; callers must check it and discard the
 * partial items. Without a budget only the per-listing cap applies.
 * @returns {Promise<any[]>} Up to `maxPages` pages of items.
 */
const fetchAllPages = async (url, token, options = {}) => {
  const { maxPages = MAX_PAGES_PER_LISTING, budget } = options;
  const items = [];
  /** @type {string | undefined} */
  let next = url;
  let pagesFetched = 0;
  while (next) {
    if (pagesFetched >= maxPages) {
      if (budget) {
        budget.exceeded = true;
      }
      break;
    }
    if (budget && budget.remaining <= 0) {
      budget.exceeded = true;
      break;
    }
    const res = await axios({
      method: "get",
      url: next,
      headers: { Authorization: `token ${token}` },
    });
    pagesFetched++;
    if (budget) {
      budget.remaining--;
    }
    items.push(...res.data);
    next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.link || "")?.[1];
  }
  return items;
};

/**
 * Count the user's commits on all branches of every repository they own,
 * forks included. Commits reachable from several branches count once.
 *
 * The walk is hard-capped (see MAX_* constants above). If any cap is hit
 * before the walk completes, the partial count is discarded and the result
 * of the single-call commit search is returned instead, in the same shape.
 *
 * @param {object} variables Fetcher variables.
 * @param {string} token GitHub token.
 * @returns {Promise<{ data: { total_count: number } }>} Total in the same shape as commit search.
 */
const fetchAllBranchCommits = async (variables, token) => {
  const budget = { remaining: MAX_COMMIT_FETCH_REQUESTS, exceeded: false };
  const repos = [];
  let after = null;
  let repoPagesFetched = 0;
  do {
    const res = await request(
      {
        query: `
        query repos($login: String!, $after: String) {
          user(login: $login) {
            repositories(first: 100, ownerAffiliations: OWNER, after: $after) {
              nodes { nameWithOwner }
              pageInfo { hasNextPage endCursor }
            }
          }
        }`,
        variables: { login: variables.login, after },
      },
      { Authorization: `bearer ${token}` },
    );
    if (res.data.errors) {
      // Let the retryer see rate limit and auth errors.
      return res;
    }
    repoPagesFetched++;
    const page = res.data.data.user.repositories;
    repos.push(...page.nodes.map((node) => node.nameWithOwner));
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    if (repos.length > MAX_REPOS_WALKED) {
      budget.exceeded = true;
    }
    if (after && repoPagesFetched >= MAX_REPO_PAGES) {
      budget.exceeded = true;
    }
  } while (after && !budget.exceeded);

  if (!budget.exceeded) {
    const shas = new Set();
    const api = "https://api.github.com/repos";
    for (const repo of repos) {
      if (budget.exceeded) {
        break;
      }
      const branches = await fetchAllPages(
        `${api}/${repo}/branches?per_page=100`,
        token,
        { budget },
      );
      if (budget.exceeded) {
        break;
      }
      if (branches.length > MAX_BRANCHES_PER_REPO) {
        budget.exceeded = true;
        break;
      }
      for (const branch of branches) {
        if (budget.exceeded) {
          break;
        }
        const commits = await fetchAllPages(
          `${api}/${repo}/commits?sha=${encodeURIComponent(branch.name)}&author=${variables.login}&per_page=100`,
          token,
          { budget },
        );
        if (budget.exceeded) {
          break;
        }
        commits.forEach((commit) => shas.add(commit.sha));
      }
    }
    if (!budget.exceeded) {
      return { data: { total_count: shas.size } };
    }
  }

  logger.log(
    "All-branch commit walk exceeded its request caps; falling back to commit search.",
  );
  return fetchTotalCommits(variables, token);
};

/**
 * Fetch all the commits for all the repositories of a given username.
 *
 * @param {string} username GitHub username.
 * @returns {Promise<number>} Total commits.
 *
 * @description Done like this because the GitHub API does not provide a way to fetch all the commits. See
 * #92#issuecomment-661026467 and #211 for more information.
 */
const totalCommitsFetcher = async (username) => {
  if (!githubUsernameRegex.test(username)) {
    logger.log("Invalid username provided.");
    throw new Error("Invalid username provided.");
  }

  let res;
  try {
    res = await retryer(
      countAllBranchCommits ? fetchAllBranchCommits : fetchTotalCommits,
      { login: username },
    );
  } catch (err) {
    logger.log(err);
    throw new Error(err);
  }

  const totalCount = res.data.total_count;
  if (!totalCount || isNaN(totalCount)) {
    throw new CustomError(
      "Could not fetch total commits.",
      CustomError.GITHUB_REST_API_ERROR,
    );
  }
  return totalCount;
};

/**
 * Fetch stats for a given username.
 *
 * @param {string} username GitHub username.
 * @param {boolean} include_all_commits Include all commits.
 * @param {string[]} exclude_repo Repositories to exclude.
 * @param {boolean} include_merged_pull_requests Include merged pull requests.
 * @param {boolean} include_discussions Include discussions.
 * @param {boolean} include_discussions_answers Include discussions answers.
 * @param {number|undefined} commits_year Year to count total commits
 * @returns {Promise<import("./types").StatsData>} Stats data.
 */
const fetchStats = async (
  username,
  include_all_commits = false,
  exclude_repo = [],
  include_merged_pull_requests = false,
  include_discussions = false,
  include_discussions_answers = false,
  commits_year,
) => {
  if (!username) {
    throw new MissingParamError(["username"]);
  }

  const stats = {
    name: "",
    totalPRs: 0,
    totalPRsMerged: 0,
    mergedPRsPercentage: 0,
    totalReviews: 0,
    totalCommits: 0,
    totalIssues: 0,
    totalStars: 0,
    totalDiscussionsStarted: 0,
    totalDiscussionsAnswered: 0,
    contributedTo: 0,
    rank: { level: "C", percentile: 100 },
  };

  let res = await statsFetcher({
    username,
    includeMergedPullRequests: include_merged_pull_requests,
    includeDiscussions: include_discussions,
    includeDiscussionsAnswers: include_discussions_answers,
    startTime: commits_year ? `${commits_year}-01-01T00:00:00Z` : undefined,
  });

  // Catch GraphQL errors.
  if (res.data.errors) {
    logger.error(res.data.errors);
    if (res.data.errors[0].type === "NOT_FOUND") {
      throw new CustomError(
        res.data.errors[0].message || "Could not fetch user.",
        CustomError.USER_NOT_FOUND,
      );
    }
    if (res.data.errors[0].message) {
      throw new CustomError(
        wrapTextMultiline(res.data.errors[0].message, 90, 1)[0],
        res.statusText,
      );
    }
    throw new CustomError(
      "Something went wrong while trying to retrieve the stats data using the GraphQL API.",
      CustomError.GRAPHQL_ERROR,
    );
  }

  const user = res.data.data.user;

  stats.name = user.name || user.login;

  // if include_all_commits, fetch all commits using the REST API.
  if (include_all_commits) {
    stats.totalCommits = await totalCommitsFetcher(username);
  } else {
    stats.totalCommits = user.commits.totalCommitContributions;
  }

  stats.totalPRs = user.pullRequests.totalCount;
  if (include_merged_pull_requests) {
    stats.totalPRsMerged = user.mergedPullRequests.totalCount;
    stats.mergedPRsPercentage =
      (user.mergedPullRequests.totalCount / user.pullRequests.totalCount) *
        100 || 0;
  }
  stats.totalReviews = user.reviews.totalPullRequestReviewContributions;
  stats.totalIssues = user.openIssues.totalCount + user.closedIssues.totalCount;
  if (include_discussions) {
    stats.totalDiscussionsStarted = user.repositoryDiscussions.totalCount;
  }
  if (include_discussions_answers) {
    stats.totalDiscussionsAnswered =
      user.repositoryDiscussionComments.totalCount;
  }
  stats.contributedTo = user.repositoriesContributedTo.totalCount;

  // Retrieve stars while filtering out repositories to be hidden.
  const allExcludedRepos = [...exclude_repo, ...excludeRepositories];
  let repoToHide = new Set(allExcludedRepos);

  stats.totalStars = user.repositories.nodes
    .filter((data) => {
      return !repoToHide.has(data.name);
    })
    .reduce((prev, curr) => {
      return prev + curr.stargazers.totalCount;
    }, 0);

  stats.rank = calculateRank({
    all_commits: include_all_commits,
    commits: stats.totalCommits,
    prs: stats.totalPRs,
    reviews: stats.totalReviews,
    issues: stats.totalIssues,
    repos: user.repositories.totalCount,
    stars: stats.totalStars,
    followers: user.followers.totalCount,
  });

  return stats;
};

export {
  fetchStats,
  fetchAllBranchCommits,
  MAX_COMMIT_FETCH_REQUESTS,
  MAX_PAGES_PER_LISTING,
  MAX_REPOS_WALKED,
  MAX_BRANCHES_PER_REPO,
  MAX_REPO_PAGES,
};
export default fetchStats;
