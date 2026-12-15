import { expect, test } from "@playwright/test";
import { personalPinsCloud } from "./helpers/personalPinsCloud.mjs";
import { closedSummarySeed, eventId } from "./helpers/closedSummaryFixture.mjs";

test.use({ serviceWorkers: "block" });

async function recordReceiptFeedback(page) {
  await page.evaluate(() => {
    window.__receiptFeedback = { transferId: null, observations: [] };
    const record = window.__receiptFeedback;
    const observer = new MutationObserver((records) => {
      for (const mutation of records) {
        for (const layer of mutation.addedNodes) {
          if (!(layer instanceof HTMLElement) || !layer.classList.contains("payment-receipt-feedback")) continue;

          const observed = {
            ariaHidden: layer.getAttribute("aria-hidden"),
            pointerEvents: getComputedStyle(layer).pointerEvents,
            sparks: layer.querySelectorAll(".payment-receipt-spark").length,
            animations: layer.getAnimations({ subtree: true }).length,
            anchorError: null
          };
          record.observations.push(observed);
          const activeId = record.transferId;

          // Capture geometry in the same browser document before the effect
          // retires. The remote test runner reads the recorded result later.
          requestAnimationFrame(() => requestAnimationFrame(() => {
            if (!layer.isConnected) return;
            const confirmation = document.querySelector(".settlement-celebration-mark");
            const transfer = [...document.querySelectorAll(".transfer-row[data-transfer-id]")]
              .find((row) => row.dataset.transferId === activeId);
            const target = confirmation ?? transfer?.querySelector(".transfer-action-buttons button");
            const origin = layer.querySelector(".payment-receipt-origin");
            if (!target || !origin) return;
            const a = origin.getBoundingClientRect();
            const b = target.getBoundingClientRect();
            const expectedX = Math.max(32, Math.min(innerWidth - 32, b.left + b.width / 2));
            const expectedY = Math.max(48, Math.min(innerHeight - 80, b.top + b.height / 2));
            observed.anchorError = Math.hypot(a.left - expectedX, a.top - expectedY);
          }));
        }
      }
    });
    observer.observe(document.body, { childList: true });
  });
}

const rootSizes = [{ pixels: 16, label: "" }, { pixels: 32, label: " enlarged root32" }];

for (const text of rootSizes) {
  for (const mode of ["motion", "system-reduced", "app-reduced"]) {
    test(`acknowledged receipt feedback ${mode}${text.label}`, async ({ page, baseURL }) => {
      await page.emulateMedia({ reducedMotion: mode === "system-reduced" ? "reduce" : "no-preference" });
      expect(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches))
        .toBe(mode === "system-reduced");

      if (text.pixels > 16) {
        await page.setViewportSize({ width: 320, height: 852 });
        await page.addInitScript((size) => {
          const url = new URL(location.href);
          url.searchParams.set("dynamic-type-preview", String(size));
          history.replaceState(history.state, "", url);
        }, text.pixels);
      }

      const cloud = await personalPinsCloud(page, baseURL, closedSummarySeed({ locked: true }), {
        accountId: "closed-summary-owner",
        profileUpdatedAt: "2026-09-03T08:00:00.000Z"
      });
      await expect.poll(() => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize)))
        .toBe(text.pixels);

      await page.locator(`[data-action="open-event"][data-event-id="${eventId}"]`).click();
      await page.locator(".event-workspace-summary").click();
      await expect.poll(() => cloud.state().events[0].transfers.length).toBe(2);
      const before = cloud.state().events[0].expenses;
      const transfers = cloud.state().events[0].transfers;

      if (mode === "app-reduced") {
        await page.evaluate(() => document.documentElement.classList.add("accessibility-reduced-motion"));
      }
      await recordReceiptFeedback(page);

      for (const [index, transfer] of transfers.entries()) {
        await page.evaluate((id) => { window.__receiptFeedback.transferId = id; }, transfer.id);
        await page.locator(`.transfer-row [data-action="mark-paid"][data-transfer-id="${transfer.id}"]`).click();
        await expect.poll(() => cloud.state().events[0].transfers.find((item) => item.id === transfer.id).status)
          .toBe("paid");

        if (mode === "motion") {
          const observations = () => page.evaluate(() => window.__receiptFeedback.observations);
          await expect.poll(async () => (await observations()).length).toBe(index + 1);
          await expect.poll(async () => (await observations())[index]?.anchorError).not.toBeNull();
          const observed = (await observations())[index];
          expect(observed).toMatchObject({
            ariaHidden: "true",
            sparks: 12,
            pointerEvents: "none",
            animations: index === 0 ? 14 : 13
          });
          expect(observed.anchorError, "feedback follows the confirmed control at the expected viewport position")
            .toBeLessThan(2);
        } else {
          expect(await page.evaluate(() => window.__receiptFeedback.observations.length)).toBe(0);
        }
        await expect(page.locator(".payment-receipt-feedback")).toHaveCount(0);
      }

      await expect(page.locator(".settlement-celebration-dialog")).toBeVisible();
      await page.getByRole("button", { name: "הישאר בסיכום", exact: true }).click();
      await expect(page.locator("[data-app-dialog-inert],[data-app-dialog-inert-container]")).toHaveCount(0);
      expect(cloud.state().events[0].expenses).toEqual(before);
      expect(cloud.errors).toEqual([]);
    });
  }
}
