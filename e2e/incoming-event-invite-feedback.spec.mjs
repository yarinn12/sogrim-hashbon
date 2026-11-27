import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PUBLIC_ORIGIN } from "../src/domain/publicOrigin.mjs";
import { accountEntryAuthOrigin, accountEntryCorsHeaders, prepareAccountEntry, expectNoExternalFailures } from "./helpers/accountEntryBatchPresentation.mjs";

const eventId = "event-invite-feedback-audit";
const token = "abcdefghijklmnopqrstuvwxyz_ABCDEFGHIJKLMNOPQRSTUVWXYZ_123456";
const invitePath = `/?event=${eventId}&t=${token}`;

test.use({ serviceWorkers: "block" });

for (const scenario of [
  {
    name: "expired",
    status: 410,
    code: "EVENT_INVITE_EXPIRED",
    message: "תוקף קישור ההצטרפות פג. צריך לבקש קישור חדש."
  },
  {
    name: "another recipient",
    status: 403,
    code: "PRIVATE_INVITE_RECIPIENT_MISMATCH",
    message: "ההזמנה הפרטית נשלחה לחשבון אחר."
  },
  {
    name: "temporary outage",
    status: 503,
    code: "EVENT_INVITES_UNAVAILABLE",
    message: "ההזמנות אינן זמינות כרגע. כדאי לנסות שוב בעוד רגע."
  }
]) {
  test(`incoming event invitation explains ${scenario.name}`, async ({ page, baseURL }, testInfo) => {
    const fixture = await prepareAccountEntry(page, baseURL, { authenticated: true });
    const largeText = testInfo.project.name === "iphone-large-text";
    if (largeText) await page.setViewportSize({ width: 320, height: 852 });
    let redeemCalls = 0;
    await page.route("**/api/event-invites/redeem", async (route) => {
      redeemCalls += 1;
      await route.fulfill({
        status: scenario.status,
        json: { code: scenario.code, retryable: scenario.status === 503 }
      });
    });

    await page.goto(invitePath + (largeText ? "&dynamic-type-preview=32" : ""));
    await expect.poll(() => redeemCalls).toBeGreaterThan(0);
    await expect(page.locator("[data-screen-kind=home]")).toBeVisible();
    await expect(page.locator(".notice:visible")).toContainText(scenario.message);
    await expect(page.locator("body")).not.toContainText("קישור ההזמנה לא נמצא.");
    await expect(page.locator(`[data-screen-kind=event][data-event-id="${eventId}"]`)).toHaveCount(0);
    expectNoExternalFailures(fixture);

    const pendingUrl = await page.evaluate(() => sessionStorage.getItem("sogrim-pending-invite-url"));
    if (scenario.status === 503) {
      expect(pendingUrl).toContain(eventId);
      await page.route("**/api/event-invites/redeem", (route) => route.fulfill({
        status: 410,
        json: { code: "EVENT_INVITE_EXPIRED", retryable: false }
      }));
      await page.reload();
      await expect(page.locator("[data-screen-kind=home]")).toBeVisible();
      await expect(page.locator(".notice:visible")).toContainText("תוקף קישור ההצטרפות פג. צריך לבקש קישור חדש.");
      expect(await page.evaluate(() => sessionStorage.getItem("sogrim-pending-invite-url"))).toBeNull();
    } else {
      expect(pendingUrl).toBeNull();
    }
  });
}

test("opening an invitation from the inbox explains a temporary failure and the expired link on retry", async ({ page, baseURL }, testInfo) => {
  const fixture = await prepareAccountEntry(page, baseURL, { authenticated: true });
  const baseline = process.env.INBOX_INVITE_TEST_SOURCE_DIR;
  if (baseline) {
    const source = await readFile(resolve(baseline, "src/app.mjs"), "utf8");
    await page.route("**/src/app.mjs*", route => route.fulfill({ contentType: "text/javascript", body: source }));
  }

  const invitation = {
    id: "inbox-invitation-qa",
    activity_id: "inbox-invitation-qa-activity",
    event_id: eventId,
    kind: "event-invite",
    title: "הזמנה לאירוע בדיקה",
    body: "פתיחת הזמנה מתוך ההתראות",
    view: "event",
    action_url: new URL(invitePath, PUBLIC_ORIGIN).href,
    created_at: "2026-10-10T10:00:00.000Z",
    read_at: null
  };
  await page.route(url => url.origin === accountEntryAuthOrigin && url.pathname.endsWith("/notification_inbox"), route => {
    const method = route.request().method();
    if (method === "GET") return route.fulfill({ headers: accountEntryCorsHeaders, json: [invitation] });
    if (method === "PATCH") invitation.read_at = route.request().postDataJSON().read_at;
    return route.fulfill({ status: 204, headers: accountEntryCorsHeaders });
  });

  const tries = [];
  await page.route("**/api/event-invites/redeem", route => {
    tries.push(route.request().postDataJSON());
    return tries.length === 1
      ? route.fulfill({ status: 503, json: { code: "EVENT_INVITES_UNAVAILABLE", retryable: true } })
      : route.fulfill({ status: 410, json: { code: "EVENT_INVITE_EXPIRED", retryable: false } });
  });

  const enlarged = testInfo.project.name === "iphone-large-text";
  if (enlarged) await page.setViewportSize({ width: 320, height: 852 });
  await page.goto(enlarged ? "/?dynamic-type-preview=32" : "/");
  await page.locator('.product-app-nav [data-nav-destination="notifications"]').click();
  const inbox = page.locator('[data-screen-kind="notifications"]');
  const row = inbox.locator(`[data-notification-id="${invitation.id}"]`);
  await row.click();
  await expect(inbox.locator(".notice:visible")).toContainText("לא הצלחנו לפתוח את הקישור כרגע. כדאי לבדוק את החיבור ולנסות שוב.");
  await expect(row).toBeVisible();

  await row.click();
  await expect(inbox.locator(".notice:visible")).toContainText("תוקף קישור ההצטרפות הסתיים. צריך לבקש קישור חדש.");
  expect(tries.map(body => body.eventId)).toEqual([eventId, eventId]);
  await expect(page.locator('[data-screen-kind="event"]')).toHaveCount(0);
  expectNoExternalFailures(fixture);
});
