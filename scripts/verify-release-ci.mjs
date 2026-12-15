import { appendFile, writeFile } from "node:fs/promises";
import { evaluateReleaseCi, REQUIRED_RELEASE_WORKFLOWS } from "./lib/release-ci-policy.mjs";

const argument = name => { const n = process.argv.indexOf(name); return n < 0 ? undefined : process.argv[n + 1]; };
const source = argument("--sha") || process.env.GITHUB_SHA;
const repository = process.env.GITHUB_REPOSITORY;
const candidateBranch = argument("--candidate-branch");
const token = process.env.GITHUB_TOKEN;
if (!token) throw new Error("A read-only GitHub Actions token is required for CI verification");
if (!/^[a-f0-9]{40}$/.test(source ?? "") || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? "")) throw new Error("Invalid source identity");
async function get(path) {
  const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) throw new Error(`GitHub CI metadata request failed: ${response.status}`);
  return response.json();
}
const all = [];
if (!candidateBranch || process.argv.includes("--require-main-head")) {
  const branch = await get("branches/main");
  if (branch.commit?.sha !== source) throw new Error("Release source is not the current main commit");
}
for (let page = 1; page <= 10; page++) {
  const result = await get(`actions/runs?head_sha=${source}&per_page=100&page=${page}`);
  all.push(...result.workflow_runs);
  if (result.workflow_runs.length < 100) break;
  if (page === 10) throw new Error("CI metadata pagination limit; refusing partial verification");
}
const candidates = all.filter(run => REQUIRED_RELEASE_WORKFLOWS.some(file => run.path?.split("@")[0].endsWith(`/`+file)));
const jobsByRun = {};
const jobsPerPage = 25;
const maxJobsPerRun = 1_000;
for (const run of candidates) {
  const latestByName = new Map();
  const knownIds = new Set();
  if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1 || run.run_attempt > 10) {
    throw new Error("Invalid or unsupported number of CI attempts");
  }
  // A retry can execute only the cancelled job and its dependents. Keep the newest
  // execution of each distinct job name within this run and this source.
  for (let attempt = 1; attempt <= run.run_attempt; attempt++) {
    const namesInAttempt = new Set();
    let totalJobs;
    let jobsRead = 0;
    for (let page = 1; page <= maxJobsPerRun / jobsPerPage; page++) {
      const result = await get(`actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=${jobsPerPage}&page=${page}`);
      totalJobs ??= result.total_count;
      if (!Number.isSafeInteger(totalJobs) || totalJobs < 0 || totalJobs > maxJobsPerRun ||
          result.total_count !== totalJobs || !Array.isArray(result.jobs) ||
          result.jobs.length !== Math.min(jobsPerPage, totalJobs - jobsRead)) {
        throw new Error("Inconsistent CI job pagination; refusing partial verification");
      }
      for (const job of result.jobs) {
        if (!Number.isSafeInteger(job?.id) || job.id < 1 || knownIds.has(job.id) ||
            typeof job.name !== "string" || !job.name || namesInAttempt.has(job.name) ||
            job.run_id !== run.id || job.head_sha !== source) {
          throw new Error("Invalid, duplicate or mismatched CI job result");
        }
        knownIds.add(job.id);
        namesInAttempt.add(job.name);
        latestByName.set(job.name, job);
      }
      jobsRead += result.jobs.length;
      if (jobsRead === totalJobs) break;
    }
  }
  jobsByRun[run.id] = [...latestByName.values()];
}
const verdict=evaluateReleaseCi({source,repository,runs:all,jobsByRun,candidateBranch});
await writeFile("release-ci-receipt.json",JSON.stringify(verdict,null,2)+"\n");
console.log(JSON.stringify(verdict,null,2));
if(process.env.GITHUB_OUTPUT)await appendFile(process.env.GITHUB_OUTPUT,`ready=${verdict.passed}\nsource=${source}\n`);
if(!verdict.passed&&!process.argv.includes("--defer-pending"))process.exitCode=1;
if(verdict.failures.length)process.exitCode=1;
