import assert from "node:assert/strict";
import test from "node:test";
import { assignIos200ToInternalTesting } from "../scripts/assign-ios200-internal-testflight.mjs";

const appPath = "/v1/apps/6809952514";
const buildsLink = "/v1/betaGroups/internal-fixture/relationships/builds";
const buildResource = { type: "builds", id: "build-fixture" };

function fixture({
  linked = false, bundle = "com.sogrimhashbon.app", version = "4.59", audience = "INTERNAL_ONLY",
  internal = true, publicLink = null, incomplete = false, lostResponse = false,
  states = ["IN_BETA_TESTING"]
} = {}) {
  const posts = [];
  let detailsChecks = 0;
  const request = async (path, { method = "GET", body } = {}) => {
    if (method === "POST") {
      assert.equal(path, buildsLink);
      assert.deepEqual(body, { data: [buildResource] });
      posts.push(body);
      linked = true;
      if (lostResponse) throw new Error("Lost assignment response");
      return null;
    }
    assert.equal(method, "GET");
    const url = new URL(path, "https://api.appstoreconnect.apple.com");
    switch (url.pathname) {
      case appPath:
        return { data: { type: "apps", id: "6809952514", attributes: { bundleId: bundle } } };
      case "/v1/builds":
        assert.equal(url.searchParams.get("filter[app]"), "6809952514");
        assert.equal(url.searchParams.get("filter[version]"), "200");
        assert.equal(url.searchParams.get("filter[preReleaseVersion.platform]"), "IOS");
        return {
          data: [{ ...buildResource, attributes: { version: "200", processingState: "VALID", expired: false,
            buildAudienceType: audience, usesNonExemptEncryption: false },
          relationships: { preReleaseVersion: { data: { type: "preReleaseVersions", id: "version-fixture" } } } }],
          included: [{ type: "preReleaseVersions", id: "version-fixture", attributes: { version, platform: "IOS" } }]
        };
      case `${appPath}/betaGroups`:
        return { data: [{ type: "betaGroups", id: "internal-fixture", attributes: {
          name: "Yarin Internal Testing", isInternalGroup: internal, publicLinkEnabled: publicLink
        } }, { type: "betaGroups", id: "external-fixture", attributes: {
          name: "Another group", isInternalGroup: false
        } }] };
      case buildsLink:
        return { data: linked ? [buildResource] : [], links: { next: incomplete ? "more" : null } };
      case "/v1/builds/build-fixture/buildBetaDetail": {
        const internalBuildState = states[Math.min(detailsChecks++, states.length - 1)];
        return { data: { type: "buildBetaDetails", attributes: { internalBuildState } } };
      }
      default:
        assert.fail(`Unexpected App Store Connect path ${url.pathname}`);
    }
  };
  return { posts, run: () => assignIos200ToInternalTesting({ request, sleep: async () => {} }) };
}

test("assigns only iOS 4.59 build 200 to the existing internal group, then confirms availability", async () => {
  const { posts, run } = fixture({ states: ["READY_FOR_BETA_TESTING", "IN_BETA_TESTING"] });
  assert.deepEqual(await run(), { version: "4.59", buildNumber: "200", groupName: "Yarin Internal Testing",
    status: "IN_BETA_TESTING" });
  assert.equal(posts.length, 1);
});

test("an already assigned build is verified without another POST", async () => {
  const { posts, run } = fixture({ linked: true });
  assert.equal((await run()).status, "IN_BETA_TESTING");
  assert.equal(posts.length, 0);
});

test("an interrupted POST is verified by reading back the relationship", async () => {
  const { posts, run } = fixture({ lostResponse: true });
  assert.equal((await run()).status, "IN_BETA_TESTING");
  assert.equal(posts.length, 1);
});

test("rejects a different app, version or audience and an external or public group before writing", async () => {
  for (const [options, error] of [
    [{ bundle: "com.example.other" }, /different application/],
    [{ version: "4.58" }, /expected active/],
    [{ audience: "APP_STORE_ELIGIBLE" }, /expected active/],
    [{ internal: false }, /internal TestFlight group/],
    [{ publicLink: true }, /internal TestFlight group/],
    [{ incomplete: true }, /Incomplete group builds/]
  ]) {
    const { posts, run } = fixture(options);
    await assert.rejects(run(), error);
    assert.equal(posts.length, 0);
  }
});

test("a recorded link without internal test availability does not count as delivery", async () => {
  const { posts, run } = fixture({ states: ["READY_FOR_BETA_TESTING"] });
  await assert.rejects(run(), /did not confirm/);
  assert.equal(posts.length, 1);
});
