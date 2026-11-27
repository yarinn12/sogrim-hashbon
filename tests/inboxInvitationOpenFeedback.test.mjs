import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { notificationInboxDestination } from "../src/domain/notificationInboxDestination.mjs";

const sourceRoot = process.env.INBOX_INVITE_TEST_SOURCE_DIR || resolve(import.meta.dirname, "..");
const app = readFileSync(resolve(sourceRoot, "src/app.mjs"), "utf8");
const eventId = "synthetic-inbox-invite-event";
const inviteUrl = `https://example.invalid/i/${eventId}/t/${"a".repeat(40)}`;

function sourceBetween(startMarker, endMarker) {
  const start = app.indexOf(startMarker);
  const end = app.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `${startMarker} is missing`);
  return app.slice(start, end);
}

function inboxHarness({ actionUrl = inviteUrl, joinFailures = [], eventOnFailure = false } = {}) {
  const item = {
    id: "synthetic-inbox-invite",
    eventId,
    kind: "event-invite",
    activityId: "account-recipient",
    actionUrl,
    readAt: ""
  };
  let eventAvailable = false;
  let syncRequests = 0;
  let opened = 0;
  let joinAttempts = 0;
  const renderedNotices = [];
  const context = vm.createContext({
    screen: { name: "notifications" },
    notice: "",
    joinEventDraft: null,
    visibleNotificationInboxItems: () => [item],
    markInboxItemRead: async () => true,
    notificationInboxDestination,
    getEvent: () => eventAvailable ? { id: eventId } : null,
    render: () => { renderedNotices.push(context.notice); },
    requestResumeSync: async () => { syncRequests += 1; },
    openInboxNotificationDestination: () => { opened += 1; },
    joinExistingEventFromDraft: async () => {
      joinAttempts += 1;
      const code = joinFailures.shift();
      if (code) {
        if (eventOnFailure) eventAvailable = true;
        context.joinEventDraft.error = context.inviteJoinErrorMessage({ code });
        return;
      }
      eventAvailable = true;
      context.joinEventDraft = null;
      context.screen = { name: "event", eventId };
    }
  });
  vm.runInContext(
    sourceBetween("function inviteJoinErrorMessage(", "\nfunction ensureJoinEventDraft("),
    context
  );
  vm.runInContext(
    sourceBetween("async function openInboxNotification(", "\nfunction openInboxNotificationDestination("),
    context
  );
  return {
    context,
    open: () => context.openInboxNotification({ notificationId: item.id, eventId }),
    stats: () => ({ syncRequests, opened, joinAttempts }),
    renderedNotices
  };
}

for (const [code, expectedMessage] of [
  ["EVENT_INVITE_EXPIRED", "תוקף קישור ההצטרפות הסתיים. צריך לבקש קישור חדש."],
  ["EVENT_INVITE_REVOKED", "קישור ההצטרפות הזה כבר לא פעיל. צריך לבקש ממנהל האירוע קישור חדש."]
]) {
  test(`inbox invitation reports ${code} instead of a sync delay`, async () => {
    const h = inboxHarness({ joinFailures: [code] });
    await h.open();
    assert.equal(h.context.notice, expectedMessage);
    assert.equal(h.renderedNotices.at(-1), expectedMessage);
    assert.deepEqual(h.stats(), { syncRequests: 0, opened: 0, joinAttempts: 1 });
  });
}

test("a temporary inbox invitation failure keeps its link available for retry", async () => {
  const h = inboxHarness({ joinFailures: ["EVENT_INVITES_UNAVAILABLE"] });
  await h.open();
  assert.equal(h.context.notice, "לא הצלחנו לפתוח את הקישור כרגע. כדאי לבדוק את החיבור ולנסות שוב.");
  assert.equal(h.renderedNotices.at(-1), h.context.notice);
  assert.equal(h.context.joinEventDraft.link, inviteUrl);
  assert.deepEqual(h.stats(), { syncRequests: 0, opened: 0, joinAttempts: 1 });

  await h.open();
  assert.deepEqual(h.stats(), { syncRequests: 0, opened: 1, joinAttempts: 2 });
  assert.equal(h.context.joinEventDraft, null);
});

test("a failed join does not open an event merged locally before its save completes", async () => {
  const h = inboxHarness({ joinFailures: ["EVENT_INVITES_UNAVAILABLE"], eventOnFailure: true });
  await h.open();
  assert.equal(h.context.notice, "לא הצלחנו לפתוח את הקישור כרגע. כדאי לבדוק את החיבור ולנסות שוב.");
  assert.deepEqual(h.stats(), { syncRequests: 0, opened: 0, joinAttempts: 1 });
});

test("an event without an invitation link still reports a real sync delay", async () => {
  const h = inboxHarness({ actionUrl: "" });
  await h.open();
  assert.equal(h.context.notice, "האירוע מההתראה עדיין מסתנכרן. נסה שוב בעוד רגע.");
  assert.deepEqual(h.stats(), { syncRequests: 1, opened: 0, joinAttempts: 0 });
});
