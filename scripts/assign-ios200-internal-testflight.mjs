import { pathToFileURL } from "node:url";
import { createAppStoreClient } from "./lib/app-store-release.mjs";

const appId = "6809952514";
const bundleId = "com.sogrimhashbon.app";
const version = "4.59";
const buildNumber = "200";
const groupName = "Yarin Internal Testing";

function collection(result, label) {
  if (!Array.isArray(result?.data) || result.links?.next) {
    throw new Error(`Incomplete ${label} response from App Store Connect.`);
  }
  return result.data;
}

export async function assignIos200ToInternalTesting({
  request, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}) {
  const appResponse = await request(`/v1/apps/${appId}?fields%5Bapps%5D=bundleId`);
  const app = appResponse.data;
  if (app?.type !== "apps" || app.id !== appId || app.attributes?.bundleId !== bundleId) {
    throw new Error("App Store Connect returned a different application.");
  }

  const query = new URLSearchParams({
    "filter[app]": appId, "filter[version]": buildNumber,
    "filter[preReleaseVersion.platform]": "IOS", include: "preReleaseVersion", limit: "2"
  });
  const buildResponse = await request(`/v1/builds?${query}`);
  const builds = collection(buildResponse, "build lookup");
  const build = builds[0];
  const preRelease = buildResponse.included?.find((item) => item.type === "preReleaseVersions" &&
    item.id === build?.relationships?.preReleaseVersion?.data?.id);
  if (builds.length !== 1 || build?.type !== "builds" || !build.id ||
      build.attributes?.version !== buildNumber || build.attributes?.processingState !== "VALID" ||
      build.attributes?.expired !== false || build.attributes?.buildAudienceType !== "INTERNAL_ONLY" ||
      build.attributes?.usesNonExemptEncryption !== false ||
      preRelease?.attributes?.version !== version || preRelease.attributes.platform !== "IOS") {
    throw new Error("The expected active, processed, internal-only iOS 4.59 (200) build was not found.");
  }

  const groups = collection(await request(`/v1/apps/${appId}/betaGroups?limit=200`), "beta groups");
  const matches = groups.filter((item) => item.attributes?.name === groupName);
  const group = matches[0];
  if (matches.length !== 1 || group?.type !== "betaGroups" || !group.id ||
      group.attributes.isInternalGroup !== true || group.attributes.publicLinkEnabled === true) {
    throw new Error("The existing internal TestFlight group could not be verified.");
  }

  const linkage = `/v1/betaGroups/${encodeURIComponent(group.id)}/relationships/builds`;
  const isLinked = async () => collection(await request(`${linkage}?limit=200`), "group builds")
    .some((item) => item.type === "builds" && item.id === build.id);

  if (!(await isLinked())) {
    try {
      await request(linkage, { method: "POST", body: { data: [{ type: "builds", id: build.id }] } });
    } catch (error) {
      // A concurrent change or lost response can leave the requested relationship in place.
      if (!(await isLinked())) throw error;
    }
  }

  const detailsPath = `/v1/builds/${encodeURIComponent(build.id)}/buildBetaDetail`;
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    if (await isLinked()) {
      const detail = (await request(detailsPath)).data;
      if (detail?.type === "buildBetaDetails" && detail.attributes?.internalBuildState === "IN_BETA_TESTING") {
        return { version, buildNumber, groupName, status: "IN_BETA_TESTING" };
      }
    }
    if (attempt < 12) await sleep(5_000);
  }
  throw new Error("Apple did not confirm that build 200 is available in the internal group.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await assignIos200ToInternalTesting({ request: createAppStoreClient({
      issuerId: process.env.APPSTORE_ISSUER_ID,
      keyId: process.env.APPSTORE_API_KEY_ID,
      privateKey: process.env.APPSTORE_API_PRIVATE_KEY
    }) });
    console.log(`iOS ${result.version} (${result.buildNumber}) is IN_BETA_TESTING for ${result.groupName}.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
