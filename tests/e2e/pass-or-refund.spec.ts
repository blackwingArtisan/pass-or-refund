/**
 * The course flows in a real browser. Runs on mock PayPal (npm run test:e2e) and on the real
 * sandbox (npm run test:e2e:sandbox), where PayPal's objects are read back directly.
 * `E2E_AI_MODE=live npx playwright test -c playwright.sandbox.config.ts -g "real AI"` is the paid run.
 */
import { createHash } from "node:crypto";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { COURSE_PRICE_CENTS } from "../../src/lib/course/content";
import { GUARANTEE_TERMS } from "../../src/lib/course/policy";
import { INPUT_DIDNT_FIT } from "../../src/lib/events/plain-error";
import { samples } from "../../src/lib/course/samples";
import { fromMinor } from "../../src/lib/money";
import type { Cohort } from "../../src/lib/course/cohort";
import type { EnrollmentView } from "../../src/lib/course/types";
import { testRunState } from "./test-run";
import { payInPayPalWindow, paypalButtonReady } from "./paypal-popup";
import { captureBehindTheApp, readPayPalObjects, readRefunds, refundBehindTheApp } from "./paypal-reread";

const PRICE = fromMinor(COURSE_PRICE_CENTS, "USD");
const LIVE_AI = process.env.E2E_AI_MODE === "live";
/** Read at build time, so this has to match the build under test. Never set on the hosted site. */
const SPONSOR_UI = process.env.NEXT_PUBLIC_SPONSOR_UI === "1";

const mode = async (request: APIRequestContext) => (await (await request.get("/api/kit/status")).json()).paypal.mode as "mock" | "sandbox";

/** PayPal's webhooks reach the mock and the hosted site. A local sandbox server has no public address, so none arrive. */
const webhooksArrive = async (request: APIRequestContext) => (await mode(request)) === "mock" || !!process.env.E2E_BASE_URL;

/**
 * PayPal sends the refund webhook within seconds most times, but a sandbox delivery can lag. Waits
 * up to 3 minutes; if it never shows, prints what the server did with each refund webhook it got,
 * so a failure says whether PayPal never delivered, the signature check refused it, or the app
 * didn't tie it to the learner.
 */
async function refundWebhookShows(team: Locator, request: APIRequestContext, id: string) {
  const started = Date.now();
  try {
    await expect(team.getByTestId("team-webhook")).toContainText(/PayPal's webhook confirmed the refund at \d{1,2}:\d{2}\s[AP]M/, { timeout: 180_000 });
    console.log(`Refund webhook for ${id} showed after ${Math.round((Date.now() - started) / 1000)} s`);
  } catch (e) {
    const { payment, refund } = await enrollmentOf(request, id);
    const { deliveries } = (await (await request.get("/api/paypal/webhook-trail")).json()) as { deliveries: { resourceId?: string; captureId?: string; eventType?: string }[] };
    const ours = deliveries.filter((d) => [payment?.captureId, refund?.refundId].includes(d.resourceId) || d.captureId === payment?.captureId);
    console.log("Webhook trail for", id, JSON.stringify({ captureId: payment?.captureId, refundId: refund?.refundId, ours, rejectedOrOther: deliveries.filter((d) => !d.eventType || d.eventType === "PAYMENT.CAPTURE.REFUNDED").slice(0, 10) }));
    throw e;
  }
}

/** A new address each time: the hosted suite keeps its data between runs, and a learner only gets one refund. */
const newEmail = (name: string) => `${name.toLowerCase().replace(/\W+/g, ".")}.${Date.now()}@example.com`;

/** The server-side test card only shows on this address, so learners never see it. */
const COURSE_FOR_TESTS = "/course?test-card=1";

async function buy(page: Page, request: APIRequestContext, name: string, email = newEmail(name)): Promise<string> {
  await page.goto(COURSE_FOR_TESTS);
  await expect(page.getByTestId("guarantee").filter({ visible: true })).toContainText("Fail the final check twice");
  await expect(page.getByText("Guarantee: one refund per PayPal account").filter({ visible: true })).toBeVisible();
  await page.getByTestId("learner-name").filter({ visible: true }).fill(name);
  await page.getByTestId("learner-email").filter({ visible: true }).fill(email);
  if ((await mode(request)) === "sandbox") {
    await page.getByTestId("sandbox-test-card").click();
  } else {
    await page.getByTestId("simulate-paypal-approval").click();
    await page.getByTestId("mock-approve").click();
  }
  await page.waitForURL(/\/learn\/en_/, { timeout: 60_000 });
  await expect(page.getByTestId("submit-attempt")).toBeVisible();
  return page.url().split("/learn/")[1];
}

/** The hosted app allows 6 AI requests a minute per address, and each submit is one. Local configs lift the limit. */
const AI_CALL_GAP_MS = 11_000;
let lastAiCall = 0;

async function submitAttempt(page: Page) {
  for (let tries = 0; ; tries++) {
    if (process.env.E2E_BASE_URL) {
      const wait = lastAiCall + AI_CALL_GAP_MS - Date.now();
      if (wait > 0) await page.waitForTimeout(wait);
      lastAiCall = Date.now();
    }
    const answered = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/attempts"));
    await page.getByTestId("submit-attempt").click();
    const res = await answered;
    // The refund agent's AI calls share the per-minute limit, so a busy minute can still refuse a submit. Wait it out once or twice.
    if (res.status() !== 429 || tries >= 2) return;
    await page.waitForTimeout((Number(res.headers()["retry-after"]) || 30) * 1000 + 500);
  }
}

async function attempt(page: Page, sample: string, number: number) {
  await page.getByTestId(`sample-${sample}`).click();
  await submitAttempt(page);
  await expect(page.getByTestId(`attempt-${number}`)).toBeVisible({ timeout: 120_000 });
  return Number(await page.getByTestId(`score-${number}`).innerText().then((t) => t.split("/")[0].trim()));
}

/**
 * Ticks off the study list one item at a time, so the next attempt can count toward a refund.
 * The sample answers always miss lines; a creator's course graded by hand-typed rules may miss none.
 */
async function review(page: Page, listed = true) {
  if (listed) await expect(page.getByTestId("mark-reviewed")).toBeDisabled();
  const items = page.locator('[data-testid^="study-item-"]');
  for (const item of await items.all()) {
    await item.click();
    await expect(item).toBeChecked();
  }
  await page.getByTestId("mark-reviewed").click();
  await expect(page.getByTestId("study-list-reviewed")).toBeVisible();
}

async function skipTheWait(page: Page) {
  await page.getByTestId("skip-wait").click();
  await expect(page.getByTestId("submit-attempt")).toBeVisible();
}

async function studyThenRetry(page: Page, listed = true) {
  await review(page, listed);
  await skipTheWait(page);
}

async function failTwice(page: Page) {
  await attempt(page, "fail1", 1);
  await studyThenRetry(page);
  await attempt(page, "fail2", 2);
  await expect(page.getByTestId("refund-waiting")).toBeVisible();
}

/** What a raw tool error looks like: a ZodError's JSON or its issue codes. A timeline never shows it unless Details is opened. */
const RAW_ERROR = /ZodError|too_big|too_small|"(code|path|origin|maximum)"\s*:|INVALID_INPUT/;

/** No tool step of this run failed, and no raw error shows anywhere on the timeline. Holds with live AI too. */
async function noFailedToolStep(page: Page, runId: string) {
  // Every timeline on the page: the team's, and the one in the What PayPal did drawer.
  const timelines = page.getByTestId("tool-call-timeline");
  await expect(timelines.locator(`[data-testid="timeline-step"][data-run="${runId}"]`).first()).toBeAttached({ timeout: 30_000 });
  await expect(timelines.locator(`[data-testid="timeline-step"][data-kind="tool"][data-status="failed"][data-run="${runId}"]`)).toHaveCount(0);
  expect((await timelines.allTextContents()).join("\n")).not.toMatch(RAW_ERROR);
}

async function approveOnTeam(page: Page, id: string) {
  await page.getByTestId("refund-waiting").getByRole("link").click();
  const team = page.getByTestId(`enrollment-${id}`);
  await expect(team.getByTestId("approval-reasons")).toBeVisible({ timeout: 90_000 });
  await expectAgentSummary(team);
  await noMockWhenLive(page);
  // The mock agent's words. A real agent words its reasons its own way.
  if (!LIVE_AI) await expect(team.getByTestId("approval-reasons")).toContainText("first refund");
  await expect(team).toContainText("Every refund needs a person's approval.");
  await expect(team).not.toContainText("refund_course_purchase");
  await team.getByTestId("approve-button").click();
  await expect(team.getByText("Refunded", { exact: true })).toBeVisible({ timeout: 60_000 });
  return team;
}

/** With AI live, nothing on the page says mock or asks for an API key. */
async function noMockWhenLive(page: Page) {
  if (!LIVE_AI) return;
  const text = await page.locator("body").innerText();
  expect(text, "a mock label on the live path").not.toMatch(/\bmock\b/i);
  expect(text).not.toContain("ANTHROPIC_API_KEY");
}

/** The approval card leads with the refund agent's own summary for the person deciding. */
async function expectAgentSummary(team: Locator) {
  const summary = team.getByTestId("agent-summary");
  await expect(summary).toContainText("Refund agent’s summary");
  expect((await summary.innerText()).length).toBeGreaterThan(60);
  if (!LIVE_AI) await expect(summary).toContainText(/Two complete fails \(\d+ and \d+\)/);
}

/** The course team passcode, read the way a judge reads it: from the Build details box on the home page. */
async function passcodeFromHome(request: APIRequestContext) {
  const html = await (await request.get("/")).text();
  const shown = /data-testid="team-passcode-shown"[^>]*>([^<]+)</.exec(html)?.[1];
  expect(shown, "the home page prints the team passcode").toBeTruthy();
  return shown!;
}

/** Signs a browser (and its API calls) in as the course team. */
async function unlockTeam(request: APIRequestContext) {
  const res = await request.post("/api/team/session", { data: { passcode: await passcodeFromHome(request) } });
  expect(res.ok()).toBe(true);
}

/** Opens the "What PayPal did" drawer on a learner page, where the PayPal calls wait closed. */
async function openPayPalDrawer(page: Page) {
  const drawer = page.getByTestId("paypal-drawer").filter({ visible: true });
  if ((await drawer.getAttribute("open")) === null) await drawer.locator("summary").click();
  return drawer;
}

const EMAIL_SHAPE = /[\w.+-]+@[\w-]+(\.[\w-]+)+/;

/** API contexts already signed in as the course team. */
const teamContexts = new WeakSet<APIRequestContext>();
/** A learner's record in full is for their own browser and the course team: the suite reads it as the team. */
async function asTeam(request: APIRequestContext) {
  if (teamContexts.has(request)) return;
  await unlockTeam(request);
  teamContexts.add(request);
}

const enrollmentOf = async (request: APIRequestContext, id: string) => {
  await asTeam(request);
  return (await (await request.get(`/api/enrollments/${id}`)).json()) as EnrollmentView;
};

const cohortOf = async (request: APIRequestContext) => (await (await request.get("/api/team/cohort")).json()) as Cohort;

type Receipt = { receiptHash: string; course: { id?: string; title: string }; rubric: { fingerprint: string }; attempts: { outcome: string; attemptHash: string; items: { verdict: string; points: number; of: number }[] }[]; refund: { refundId: string } | null };

async function receiptOf(request: APIRequestContext, id: string): Promise<Receipt> {
  await asTeam(request);
  const res = await request.get(`/api/enrollments/${id}/receipt`);
  expect(res.ok()).toBe(true);
  return (await res.json()) as Receipt;
}

async function streamText(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/** Pastes a receipt into the public check on /rubric and waits for its verdict. */
async function checkReceiptOnRubricPage(page: Page, json: string, status: "matches" | "changed") {
  await page.goto("/rubric#receipt-check");
  await page.getByTestId("receipt-text").fill(json);
  await page.getByTestId("receipt-check-submit").click();
  await expect(page.getByTestId("receipt-check")).toHaveAttribute("data-status", status);
}

/** Every script and stylesheet the page loads, so a test can read exactly what reached the browser. */
function watchCode(page: Page) {
  const bodies: Promise<string>[] = [];
  page.on("response", (response) => {
    if (["script", "stylesheet"].includes(response.request().resourceType())) bodies.push(response.text().catch(() => ""));
  });
  return async () => (await Promise.all(bodies)).join("\n");
}

// Every flow plays both sides, so each test's browser and API calls start signed in as the course team.
test.beforeEach(async ({ page, request }) => {
  await unlockTeam(page.request);
  await unlockTeam(request);
});

test.describe("who sees what", () => {
  test("a learner's name and answers reach only their own browser and the course team; anyone else with the id gets status and scores", { tag: "@live" }, async ({ page, request, browser, baseURL }) => {
    const id = await buy(page, request, "Lee Private");
    await attempt(page, "fail1", 1);
    // The learner's own browser: everything, as before.
    const own = (await (await page.request.get(`/api/enrollments/${id}`)).json()) as EnrollmentView;
    expect(own.learnerName).toBe("Lee Private");
    const answer = Object.values(own.attempts[0].answers)[0];
    expect(answer.length).toBeGreaterThan(20);
    expect((await page.request.get(`/api/enrollments/${id}/receipt`)).ok()).toBe(true);

    // Someone else who has the id: status and scores, no name, no answers, no grade receipt.
    const stranger = await browser.newContext({ baseURL, storageState: { cookies: testRunState(baseURL!).cookies, origins: [] } });
    const res = await stranger.request.get(`/api/enrollments/${id}`);
    expect(res.ok()).toBe(true);
    const shown = await res.text();
    expect(JSON.parse(shown)).toEqual({ id, limited: true, status: "active", attempts: [{ number: 1, score: own.attempts[0].score, outcome: own.attempts[0].outcome, flagged: false }] });
    expect(shown).not.toContain("Lee Private");
    expect(shown).not.toContain(answer.slice(0, 20));
    expect((await stranger.request.get(`/api/enrollments/${id}/receipt`)).status()).toBe(403);
    // Nor can they act as the learner.
    expect((await stranger.request.post(`/api/enrollments/${id}/attempts`, { data: { answers: { q1: "Not mine to send" } } })).status()).toBe(403);
    expect((await stranger.request.post(`/api/enrollments/${id}/skip-wait`)).status()).toBe(403);
    expect((await stranger.request.post(`/api/enrollments/${id}/review`, { data: {} })).status()).toBe(403);
    // Asking PayPal about the purchase doesn't hand it over either.
    expect(await (await stranger.request.post(`/api/enrollments/${id}/check-payment`)).json()).toMatchObject({ limited: true });
    const strangerPage = await stranger.newPage();
    await strangerPage.goto(`/learn/${id}`);
    await expect(strangerPage.getByTestId("learner-limited")).toBeVisible();
    await expect(strangerPage.getByTestId("limited-attempt")).toContainText(`Attempt 1: ${own.attempts[0].score} / 100`);
    await expect(strangerPage.locator("main")).not.toContainText("Lee Private");
    await expect(strangerPage.getByTestId("submit-attempt")).toHaveCount(0);
    await strangerPage.screenshot({ path: "screenshots/learner-limited.png" });

    // The course team, signed in with the passcode: everything again.
    await unlockTeam(stranger.request);
    const team = (await (await stranger.request.get(`/api/enrollments/${id}`)).json()) as EnrollmentView;
    expect(team.learnerName).toBe("Lee Private");
    expect(Object.values(team.attempts[0].answers)[0]).toBe(answer);
    await stranger.close();

    // And the learner's own page still works in full.
    await page.reload();
    await expect(page.getByTestId("attempt-1")).toBeVisible();
    await expect(page.getByTestId("learner-limited")).toHaveCount(0);
  });

  test("the course team view needs the passcode from the Build details box, and no API sends an email", async ({ page, request, browser }) => {
    const id = await buy(page, request, "Gita <i>Gate</i>", newEmail("Gita Gate"));
    await expect(page.getByText("Gita Gate").first()).toBeVisible();

    // A new visitor: no passcode yet.
    const stranger = await browser.newContext();
    const visitor = await stranger.newPage();
    await visitor.goto("/");
    const passcode = (await visitor.getByTestId("team-passcode-shown").innerText()).trim();
    expect(passcode.length).toBeGreaterThan(3);
    for (const path of ["/api/team", "/api/audit", "/api/agent/approvals", "/api/paypal/ledger", "/api/agent/runs", "/api/paypal/webhook-trail"]) {
      expect(`${path} ${(await stranger.request.get(path)).status()}`).toBe(`${path} 401`);
    }
    expect((await stranger.request.post("/api/agent/approvals/ap_nope", { data: { decision: "approved" } })).status()).toBe(401);
    expect((await stranger.request.post(`/api/enrollments/${id}/settle`, { data: { outcome: "pass", note: "x", checkedItems: [] } })).status()).toBe(401);
    expect((await stranger.request.post(`/api/enrollments/${id}/contest/ruling`, { data: { upheld: true, note: "x" } })).status()).toBe(401);
    for (const path of ["/team", "/activity"]) {
      await visitor.goto(path);
      await expect(visitor.getByTestId("team-passcode-form")).toBeVisible();
      await expect(visitor.getByTestId(`enrollment-${id}`)).toHaveCount(0);
    }
    await visitor.getByTestId("team-passcode").fill("not-it");
    await visitor.getByTestId("team-passcode-submit").click();
    await expect(visitor.getByTestId("team-passcode-form")).toContainText("isn't right");
    await visitor.getByTestId("team-passcode").fill(passcode);
    await visitor.getByTestId("team-passcode-submit").click();
    await expect(visitor.getByRole("heading", { name: "Activity" })).toBeVisible();
    await expect(visitor.getByTestId("audit-row").first()).toBeVisible();
    const activity = await visitor.locator("main").innerText();
    expect(activity).toContain("Take the course payment");
    expect(activity).not.toMatch(/capture_course_payment|refund_course_purchase|tool\.requested|tool\.executed/);
    await visitor.screenshot({ path: "screenshots/activity-plain.png" });
    await visitor.goto("/team");
    await expect(visitor.getByRole("heading", { name: "Refunds and learners" })).toBeVisible();
    await expect(visitor.getByTestId("team-access-rule")).toContainText("passcode");
    await stranger.close();

    // The test suite's buyers are hidden from a real visitor's list, and shown to the suite's own.
    const judge = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    await unlockTeam(judge.request);
    const judgeIds = ((await (await judge.request.get("/api/team")).json()) as { enrollments: EnrollmentView[] }).enrollments.map((e) => e.id);
    expect(judgeIds).not.toContain(id);
    await judge.close();
    const ours = await (await page.request.get("/api/team")).text();
    expect(ours).toContain(id);

    // No email reaches a screen: not the team list, not the enrollment, not the audit log.
    for (const path of ["/api/team", `/api/enrollments/${id}`, "/api/audit", "/api/paypal/ledger", "/api/agent/approvals"]) {
      const body = await (await page.request.get(path)).text();
      expect(`${path} ${EMAIL_SHAPE.exec(body)?.[0] ?? "none"}`).toBe(`${path} none`);
    }
    if ((await mode(request)) === "sandbox") expect((await (await request.get("/api/kit/status")).json()).paypal.buyerEmail).toBe("");
  });
});

test.describe("the course team in two clicks", () => {
  test("the Build details button opens the course team view signed in, and a stranger still needs the passcode", { tag: "@live" }, async ({ browser }) => {
    const baseURL = test.info().project.use.baseURL!;
    const judge = await browser.newContext({ baseURL, storageState: { cookies: testRunState(baseURL).cookies, origins: [] } });
    const page = await judge.newPage();
    await page.goto("/");
    expect((await judge.request.get("/api/team")).status()).toBe(401);
    await page.getByTestId("open-team-view").click();
    await page.waitForURL(/\/team(#approvals)?$/);
    await expect(page.getByRole("heading", { name: "Refunds and learners" })).toBeVisible();
    await expect(page.getByTestId("team-passcode-form")).toHaveCount(0);
    const team = await judge.request.get("/api/team");
    expect(team.status()).toBe(200);
    expect(EMAIL_SHAPE.exec(await team.text())?.[0] ?? "none").toBe("none");
    await page.screenshot({ path: "screenshots/team-two-clicks.png" });
    await judge.close();

    // The button's address with a wrong passcode, or none, signs nobody in.
    const stranger = await browser.newContext({ baseURL, storageState: { cookies: testRunState(baseURL).cookies, origins: [] } });
    for (const form of [{ passcode: "not-it" }, { passcode: "" }] as Record<string, string>[]) {
      expect((await stranger.request.post("/api/team/judge", { form, maxRedirects: 0 })).status()).toBe(303);
      expect((await stranger.request.get("/api/team")).status()).toBe(401);
    }
    await stranger.close();
  });
});

test.describe("the course team in one click", () => {
  test("after two fails, one click on Build details opens /team on the approvals list with the refund at the top", { tag: "@live" }, async ({ page, request, browser }) => {
    if (process.env.E2E_BASE_URL) test.setTimeout(600_000); // real grading on the hosted site
    const id = await buy(page, request, "Jules Judge");
    await failTwice(page);
    const baseURL = test.info().project.use.baseURL!;
    for (const screen of [
      { width: 1280, height: 900 },
      { width: 390, height: 844 },
    ]) {
      // A judge's fresh browser: no team cookie, only the test-run cookie that keeps suite learners off real lists.
      const judge = await browser.newContext({ baseURL, viewport: screen, storageState: { cookies: testRunState(baseURL).cookies, origins: [] } });
      const team = await judge.newPage();
      await team.goto("/");
      await team.getByTestId("open-team-view").click();
      await team.waitForURL(/\/team#approvals$/);
      const approvals = team.getByTestId("team-approvals");
      const card = approvals.getByTestId(`enrollment-${id}`);
      await expect(card.getByTestId("approve-button")).toBeVisible({ timeout: 90_000 });
      await expect(team.getByTestId("team-passcode-form")).toHaveCount(0);
      // The list is what opens: its heading sits in the first screen, above everyone else.
      const box = (await approvals.boundingBox())!;
      expect(box.y, `approvals top at ${screen.width}`).toBeLessThan(screen.height / 2);
      const others = team.getByTestId("team-everyone-else");
      if (await others.count()) expect((await others.boundingBox())!.y).toBeGreaterThan(box.y);
      // The decision comes first: Approve is on the screen the judge lands on, above the agent's summary and reasons.
      const approve = (await card.getByTestId("approve-button").boundingBox())!;
      expect(approve.y + approve.height, `Approve on the first screen at ${screen.width}`).toBeLessThan(screen.height);
      for (const below of ["approval-reasons", "agent-summary"]) {
        const el = card.getByTestId(below);
        if (await el.count()) expect((await el.boundingBox())!.y, `${below} under Approve at ${screen.width}`).toBeGreaterThan(approve.y);
      }
      await team.screenshot({ path: `screenshots/team-approvals-${screen.width}.png` });
      await judge.close();
    }
    // Nothing is left waiting: a decline moves no money.
    await unlockTeam(page.request);
    await page.goto("/team");
    const card = page.getByTestId(`enrollment-${id}`);
    await card.getByTestId("decline-button").click();
    await card.getByTestId("decline-note").fill("Closed by the one-click team test");
    await card.getByTestId("decline-button").click();
    await expect(card.getByTestId("refund-stopped")).toContainText("Declined", { timeout: 30_000 });
    expect((await enrollmentOf(request, id)).refund?.refundId).toBeUndefined();
  });

  test("the landing shows one idea per screen, and the graded result leads with one quote per question", { tag: "@live" }, async ({ page, request }) => {
    for (const screen of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(screen);
      await page.goto("/");
      const card = page.getByTestId("hero-refund-card");
      await expect(card).toContainText("Refund issued");
      await expect(card).toContainText("COMPLETED");
      await expect(card).toContainText(/[0-9A-Z]{17}/);
      await expect(page.getByTestId("for-creators").getByTestId("creator-numbers").locator("dd")).toHaveCount(3);
      // The six rules wait behind one expander.
      await expect(page.getByTestId("anti-gaming")).toBeHidden();
      await page.getByTestId("gaming-details").locator("summary").click();
      await expect(page.getByTestId("anti-gaming").locator("li")).toHaveCount(6);
      await page.screenshot({ path: `screenshots/landing-${screen.width}.png`, fullPage: true });
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await buy(page, request, "Rosa Result");
    await attempt(page, "fail1", 1);
    const result = page.getByTestId("attempt-1");
    // Each question shows at most one quote; the rest, and the answer, are one click away.
    const questions = result.locator('[data-testid^="question-1-"]');
    const count = await questions.count();
    expect(count).toBeGreaterThan(0);
    for (let i = 0; i < count; i++) expect(await questions.nth(i).getByTestId("deciding-quote").count()).toBeLessThanOrEqual(1);
    await expect(result.getByTestId("deciding-quote").first()).toBeVisible();
    const answer = result.locator('[data-testid^="my-answer-1-"]').first();
    await expect(answer).toBeHidden();
    await result.getByText("Show every quote and my answer").first().click();
    await expect(answer).toBeVisible();
    expect((await answer.innerText()).length).toBeGreaterThan(20);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
      await result.scrollIntoViewIfNeeded();
      await result.screenshot({ path: `screenshots/graded-result-${width}.png` });
    }
  });
});

test.describe("the story on the first screen", () => {
  test("the home page leads with the researched headline and sourced pain points", async ({ page }) => {
    await page.goto("/");
    const story = page.getByTestId("story");
    await expect(page.getByTestId("story-headline")).toContainText("up to 86%");
    await expect(page.getByTestId("story-source")).toHaveAttribute("href", /consumerfinance\.gov/);
    await expect(story).toContainText("Course promises are hard to check");
    await expect(page.locator("body")).not.toContainText(/guarantees get broken/i);
    const pains = page.getByTestId("story-pains").locator("li");
    await expect(pains).toHaveCount(4);
    for (const pain of await pains.all()) await expect(pain.locator("a[href^='https://']")).toHaveCount(1);
    await page.screenshot({ path: "screenshots/landing-story.png" });
  });

  for (const screen of [
    { name: "a laptop", width: 1440, height: 900 },
    { name: "a phone", width: 390, height: 844 },
  ]) {
    test(`on ${screen.name}, the first screen says what it is, with the button and the three steps`, { tag: "@live" }, async ({ page }) => {
      await page.setViewportSize({ width: screen.width, height: screen.height });
      await page.goto("/");
      const inView = async (testId: string) => {
        const box = await page.getByTestId(testId).boundingBox();
        expect(box, testId).not.toBeNull();
        expect(box!.y + box!.height, `${testId} bottom on ${screen.name}`).toBeLessThanOrEqual(screen.height);
      };
      // The research is one line with its source, not a panel in front of the product.
      await expect(page.getByTestId("story-headline")).toContainText("up to 86%");
      expect((await page.getByTestId("story-headline").boundingBox())!.height).toBeLessThan(screen.width < 500 ? 110 : 50);
      await expect(page.getByTestId("hero-title")).toContainText("guarantee");
      await expect(page.getByTestId("hero-cta")).toHaveText(/Try it as a learner/);
      await expect(page.getByTestId("hero-steps").locator("li")).toHaveCount(3);
      for (const id of ["story-headline", "hero-title", "hero-cta", "hero-steps"]) await inView(id);
      await page.screenshot({ path: `screenshots/first-screen-${screen.width}.png` });
    });
  }

  test("the guarantee card states the grader's sealed result, and says the judges and attempts were AI-written", { tag: "@live" }, async ({ page }) => {
    await page.goto("/");
    const accuracy = page.getByTestId("grader-accuracy");
    await expect(accuracy).toContainText("How accurate is the grader?");
    await expect(accuracy).toContainText("20 new attempts it had never seen, scored first by 2 blind judges, graded 4 times over");
    for (const line of ["No attempt both judges failed was ever passed.", "No attempt both judges scored 80 or more was ever refunded.", "89-100%", "95% of repeats", "$0.018-0.021 per decision"]) await expect(accuracy).toContainText(line);
    await expect(page.getByTestId("grader-accuracy-provenance")).toContainText(/Not real learners: the judges, the attempts and the grader are all Claude/);

    // /cohort says how this app's own attempts were decided; one grade plus three grades is every attempt.
    await page.goto("/cohort");
    const bands = page.getByRole("main").getByTestId("cohort-grading");
    await expect(bands).toContainText(/How the grader decided \d+ attempts/);
    const count = async (testId: string) => Number((await bands.getByTestId(testId).innerText()).match(/^\d+/)![0]);
    const attempts = Number((await bands.locator("p").first().innerText()).match(/\d+/)![0]);
    const [once, three, person] = [await count("cohort-graded-once"), await count("cohort-graded-three"), await count("cohort-to-person")];
    expect(once + three).toBe(attempts);
    expect(person).toBeLessThanOrEqual(three);
    expect(attempts).toBeGreaterThan(0);
    await bands.screenshot({ path: "screenshots/cohort-grading.png" });
  });

  test("the sample certificate is one click from the story", async ({ page, request }) => {
    await page.goto("/");

    await page.getByTestId("sample-pass-link").click();
    await page.waitForURL(/\/learn\/sample_pass/);
    await expect(page.getByTestId("sample-pass")).toContainText("Sample learner");
    await expect(page.getByTestId("certificate")).toContainText("Mara Lind");
    const sample = (await (await request.get("/api/enrollments/sample_pass")).json()) as EnrollmentView;
    expect(sample).toMatchObject({ status: "passed" });
    expect(sample.payment).toBeUndefined();
    await page.getByTestId("certificate").screenshot({ path: "screenshots/sample-certificate.png" });
  });

  test("prepared answers stay behind the Demo shortcuts switch until a judge turns it on", async ({ browser, request }) => {
    // A visitor with no shortcuts saved: only the test-run cookie.
    const visitor = await browser.newContext({ storageState: { cookies: testRunState(test.info().project.use.baseURL!).cookies, origins: [] } });
    const page = await visitor.newPage();
    await page.goto("/");
    await expect(page.getByTestId("for-judges")).toContainText("Demo shortcuts");
    await buy(page, request, "Juno Judge");
    const toggle = page.getByTestId("judge-toggle");
    await expect(toggle).toBeHidden();
    await page.getByTestId("judge-tools").locator("summary").click();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(page.getByTestId("sample-buttons")).toHaveCount(0);
    await toggle.click();
    await expect(page.getByTestId("sample-buttons")).toContainText("Fill all four answers with a prepared example");
    await page.getByTestId("sample-fail1").click();
    await expect(page.getByTestId("answer-q1")).not.toHaveValue("");
    await page.reload();
    await page.getByTestId("judge-tools").locator("summary").click();
    await expect(page.getByTestId("judge-toggle")).toHaveAttribute("aria-checked", "true");
    await page.getByTestId("judge-toggle").click();
    await expect(page.getByTestId("sample-buttons")).toHaveCount(0);
    await visitor.close();
  });

  test("learner pages keep PayPal's calls in a closed What PayPal did drawer, the course team's stay open, and the guarantee is four lines", { tag: "@live" }, async ({ page, request }) => {
    // HTTP codes, debug ids and raw PayPal paths are evidence for whoever opens the drawer, not the learner's page.
    const evidence = /HTTP \d{3}|debug_id|debug id|\b(GET|POST|PATCH) \/v[12]\//i;
    await page.goto("/course");
    const guarantee = page.getByTestId("guarantee").filter({ visible: true });
    await expect(guarantee.locator("li")).toHaveCount(4);
    expect(await page.locator("main").innerText()).not.toMatch(evidence);
    await guarantee.getByTestId("guarantee-full-terms").click();
    await expect(page).toHaveURL(/\/terms$/);
    await expect(page.getByTestId("guarantee-terms").locator("li")).toHaveCount(GUARANTEE_TERMS.length);

    const id = await buy(page, request, "Della Drawer");
    const drawer = page.getByTestId("paypal-drawer").filter({ visible: true });
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText("What PayPal did");
    expect(await drawer.getAttribute("open")).toBeNull();
    await expect(page.getByTestId("tool-call-timeline")).toBeHidden();
    // The capture's steps have reached the page, behind the closed drawer.
    await expect(page.getByTestId("step-title").first()).toBeAttached({ timeout: 20_000 });
    expect(await page.locator("main").innerText()).not.toMatch(evidence);
    await openPayPalDrawer(page);
    await expect(drawer.getByTestId("tool-call-timeline")).toBeVisible();
    await expect(drawer.getByTestId("tool-call-timeline")).toContainText(/HTTP \d{3}/, { timeout: 20_000 });

    // The course team's page keeps its timeline open.
    await unlockTeam(page.request);
    await page.goto("/team");
    await expect(page.getByTestId("tool-call-timeline").filter({ visible: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("paypal-drawer")).toHaveCount(0);
    void id;
  });

  test("learner and creator screens show only the product: judge tools wait in one Build details menu, and clean mode hides it", { tag: "@live" }, async ({ browser, request }) => {
    const baseURL = test.info().project.use.baseURL!;
    // The activity timeline keeps its per-call PayPal and AI labels: that is the product's evidence, not judge chrome.
    const chrome = /recorded verdicts|Demo shortcuts|prepared example|\$\d+\.\d+ \/ \$\d/;
    // A visitor with nothing saved: only the test-run cookie.
    const visitor = await browser.newContext({ baseURL, storageState: { cookies: testRunState(baseURL).cookies, origins: [] } });
    const page = await visitor.newPage();
    await buy(page, request, "Nell Neutral");
    const learnPage = page.url();
    await expect(page.getByTestId("submit-attempt")).toBeVisible();
    const tools = page.getByTestId("judge-tools");
    await expect(tools).toHaveCount(1);
    await expect(page.getByTestId("mode-badges")).toBeHidden();
    await expect(page.getByTestId("judge-toggle")).toBeHidden();
    await expect(page.getByTestId("sample-buttons")).toHaveCount(0);
    expect(await page.locator("main").innerText()).not.toMatch(chrome);
    await page.goto("/cohort");
    await expect(page.getByRole("heading", { name: "Cohort results" })).toBeVisible();
    await expect(page.getByTestId("mode-badges")).toBeHidden();
    expect(await page.locator("main").innerText()).not.toMatch(chrome);
    // Opening the menu shows the modes and the switch.
    await tools.locator("summary").click();
    await expect(page.getByTestId("mode-badges")).toBeVisible();
    await expect(page.getByTestId("judge-toggle")).toBeVisible();
    // The learner's own browser cookies (the purchase's, and the test-run one) carry over to the clean recording.
    const { cookies } = await visitor.storageState();
    await visitor.close();

    // Clean mode, as the demo records it: no Build details menu or box, no prepared answers, even with shortcuts saved.
    const clean = await browser.newContext({
      baseURL,
      storageState: { cookies, origins: [{ origin: new URL(baseURL).origin, localStorage: [{ name: "por_clean", value: "1" }, { name: "por_judge", value: "1" }] }] },
    });
    const recorded = await clean.newPage();
    await recorded.goto("/");
    await expect(recorded.getByTestId("hero-cta")).toBeVisible();
    await expect(recorded.getByTestId("for-judges")).toHaveCount(0);
    await recorded.goto(learnPage);
    await expect(recorded.getByTestId("submit-attempt")).toBeVisible();
    await expect(recorded.getByTestId("judge-tools")).toHaveCount(0);
    await expect(recorded.getByTestId("sample-buttons")).toHaveCount(0);
    await expect(recorded.getByTestId("mode-badges")).toHaveCount(0);
    await clean.close();
  });

  test("the home page is about two screens at 1440 wide", { tag: "@live" }, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    await expect(page.getByRole("main").getByTestId("cohort-stats")).toBeVisible();
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    console.log("Home page height at 1440:", height, "px =", (height / 900).toFixed(2), "screens");
    expect(height).toBeLessThanOrEqual(900 * 2.4);
  });

  test("a learner buys a creator-made course at the creator's price, fails twice and is refunded through PayPal, graded on the rubric the purchase locked", { tag: "@live" }, async ({ page, request }) => {
    if (process.env.E2E_BASE_URL) test.setTimeout(600_000);
    // The creator's course: the sample rubric's questions under a new title (so a new fingerprint), at $29.
    const sampleRubric = await (await request.get("/api/rubric/1")).json();
    const title = `Knife Care Basics ${Date.now().toString(36)}`;
    const made = await request.post("/api/creator/courses", { data: { pasted: JSON.stringify({ ...sampleRubric, title }), price: "29" } });
    expect(made.ok()).toBe(true);
    const course = (await made.json()) as { id: string; fingerprint: string; path: string; priceCents: number };
    expect(course.priceCents).toBe(2900);

    await page.goto(`${course.path}?test-card=1`);
    const buyBox = page.getByTestId("creator-buy");
    await expect(buyBox).toContainText("$29.00");
    await expect(buyBox.getByTestId("guarantee")).toContainText("The $29.00 guarantee");
    await buyBox.getByTestId("learner-name").fill("Cree Ator Buyer");
    await buyBox.getByTestId("learner-email").fill(newEmail("Cree Ator Buyer"));
    if ((await mode(request)) === "sandbox") await buyBox.getByTestId("sandbox-test-card").click();
    else {
      await buyBox.getByTestId("simulate-paypal-approval").click();
      await page.getByTestId("mock-approve").click();
    }
    await page.waitForURL(/\/learn\/en_/, { timeout: 60_000 });
    const id = page.url().split("/learn/")[1];
    const bought = await enrollmentOf(request, id);
    expect(bought).toMatchObject({ courseId: course.id, courseSlug: course.id, priceCents: 2900, rubric: { fingerprint: course.fingerprint } });
    expect(bought.payment?.capturedCents).toBe(2900);
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await expect(page.getByTestId("receipt")).toContainText("$29.00 paid through PayPal");
    await expect(page.getByTestId("rubric-fingerprint").first()).toHaveText(course.fingerprint.match(/.{4}/g)!.join(" "));
    // No prepared answers on a creator's course: the learner writes them.
    await expect(page.getByTestId("sample-buttons")).toHaveCount(0);

    const answerWith = async (answers: Record<string, string>, number: number) => {
      for (const [q, text] of Object.entries(answers)) await page.getByTestId(`answer-${q}`).fill(text);
      await submitAttempt(page);
      await expect(page.getByTestId(`attempt-${number}`)).toBeVisible({ timeout: 120_000 });
    };
    await answerWith(samples.fail1, 1);
    await expect(page.getByTestId("fail-count")).toContainText("1 of 2 completed attempts");
    await studyThenRetry(page, false);
    await answerWith(samples.fail2, 2);
    await expect(page.getByTestId("refund-waiting")).toBeVisible({ timeout: 90_000 });

    await approveOnTeam(page, id);
    await page.goto(`/learn/${id}`);
    await expect(page.getByTestId("refund-issued")).toBeVisible();
    await expect(page.getByTestId("refund-amount")).toHaveText("$29.00");
    await expect(page.getByTestId("refund-status")).toHaveText(/COMPLETED|PENDING/, { timeout: 60_000 });
    const { payment, refund } = await enrollmentOf(request, id);
    expect(refund?.refundedCents).toBe(2900);
    if ((await mode(request)) === "sandbox") {
      const paypal = await readPayPalObjects(payment!.orderId, payment!.captureId!, refund!.refundId);
      console.log("PayPal re-read:", JSON.stringify({ creatorCourse: [course.id, paypal.order.id, paypal.order.status], capture: [paypal.capture.id, paypal.capture.status, paypal.capture.amount?.value], refund: [paypal.refund?.id, paypal.refund?.status, paypal.refund?.amount?.value] }));
      expect(paypal.capture.amount?.value).toBe("29.00");
      expect(paypal.capture.status).toBe("REFUNDED");
      expect(paypal.refund?.status).toBe("COMPLETED");
      expect(paypal.refund?.amount?.value).toBe("29.00");
    }
    // The sample course's cohort numbers leave creators' courses out.
    const cohort = await cohortOf(request);
    expect(JSON.stringify(cohort)).not.toContain(course.id);

    // The grade receipt names the creator's course, the fingerprint locked at purchase and PayPal's refund id, and checks out.
    await page.getByTestId("grade-receipt-link").click();
    await expect(page.getByTestId("receipt-refund-id")).toHaveText(refund!.refundId!);
    const receipt = await receiptOf(request, id);
    expect(receipt).toMatchObject({ course: { id: course.id, title }, rubric: { fingerprint: course.fingerprint }, refund: { refundId: refund!.refundId } });
    expect(receipt.attempts.map((a) => a.outcome)).toEqual(["fail", "fail"]);
    await checkReceiptOnRubricPage(page, JSON.stringify(receipt), "matches");
  });

  test("a creator's earnings card: sold, refunded, net and refund rate, each read back from PayPal, at the creator's own price", { tag: "@live" }, async ({ page, request }) => {
    if (process.env.E2E_BASE_URL) test.setTimeout(600_000);
    const sandbox = (await mode(request)) === "sandbox";
    // The creator's course: the sample rubric's questions under a new title, at $39 (the sample sells at $49).
    const sampleRubric = await (await request.get("/api/rubric/1")).json();
    const title = `Whetstone Care ${Date.now().toString(36)}`;
    const made = await request.post("/api/creator/courses", { data: { pasted: JSON.stringify({ ...sampleRubric, title }), price: "39" } });
    expect(made.ok()).toBe(true);
    const course = (await made.json()) as { id: string; fingerprint: string; path: string; priceCents: number };
    expect(course.priceCents).toBe(3900);
    const card = page.getByRole("main").getByTestId("earnings-card");
    await page.goto(course.path);
    await expect(card.getByTestId("earnings-sold")).toHaveText("$0.00");
    await expect(card.getByTestId("earnings-refund-rate")).toHaveText("0%");

    const buyAt = async (name: string) => {
      await page.goto(`${course.path}?test-card=1`);
      const buyBox = page.getByTestId("creator-buy");
      await expect(buyBox).toContainText("$39.00");
      await buyBox.getByTestId("learner-name").fill(name);
      await buyBox.getByTestId("learner-email").fill(newEmail(name));
      if (sandbox) await buyBox.getByTestId("sandbox-test-card").click();
      else {
        await buyBox.getByTestId("simulate-paypal-approval").click();
        await page.getByTestId("mock-approve").click();
      }
      await page.waitForURL(/\/learn\/en_/, { timeout: 60_000 });
      return page.url().split("/learn/")[1];
    };
    const answerWith = async (answers: Record<string, string>, number: number) => {
      for (const [q, text] of Object.entries(answers)) await page.getByTestId(`answer-${q}`).fill(text);
      await submitAttempt(page);
      await expect(page.getByTestId(`attempt-${number}`)).toBeVisible({ timeout: 120_000 });
    };
    // One learner fails twice and is refunded through PayPal; the other keeps the course.
    const refundedId = await buyAt("Wren Whetstone");
    await answerWith(samples.fail1, 1);
    await studyThenRetry(page, false);
    await answerWith(samples.fail2, 2);
    await expect(page.getByTestId("refund-waiting")).toBeVisible({ timeout: 90_000 });
    await approveOnTeam(page, refundedId);
    await page.goto(`/learn/${refundedId}`);
    await expect(page.getByTestId("refund-status")).toHaveText(/COMPLETED|PENDING/, { timeout: 60_000 });
    const keptId = await buyAt("Kit Keeper");

    // What PayPal itself holds for the two orders, read straight from PayPal (sandbox) or the app's record of it (mock).
    const [refunded, kept] = [await enrollmentOf(request, refundedId), await enrollmentOf(request, keptId)];
    let expected = { sold: 7800, refunded: 3900 };
    if (sandbox) {
      const a = await readPayPalObjects(refunded.payment!.orderId, refunded.payment!.captureId!, refunded.refund!.refundId);
      const b = await readPayPalObjects(kept.payment!.orderId, kept.payment!.captureId!);
      const c = (v?: string) => Math.round(Number(v ?? 0) * 100);
      expected = { sold: c(a.capture.amount.value) + c(b.capture.amount.value), refunded: a.refund?.status === "COMPLETED" ? c(a.refund.amount.value) : 0 };
      console.log("PayPal re-read:", JSON.stringify({ earnings: [course.id, [a.order.id, a.capture.amount.value, a.capture.status, a.refund?.id, a.refund?.status], [b.order.id, b.capture.amount.value, b.capture.status]] }));
      expect(a.order.purchase_units[0].invoice_id).toMatch(new RegExp(`^PR-v1-${course.fingerprint}-${refundedId}$`));
    }
    expect(expected.sold).toBe(7800);

    // The card on the course page, read back from PayPal just now.
    const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
    await page.goto(course.path);
    await expect(card.getByTestId("earnings-sold")).toHaveText(usd(expected.sold));
    await expect(card.getByTestId("earnings-refunded")).toHaveText(usd(expected.refunded));
    await expect(card.getByTestId("earnings-net")).toHaveText(usd(expected.sold - expected.refunded));
    await expect(card.getByTestId("earnings-refund-rate")).toHaveText(expected.refunded ? "50%" : "0%");
    await expect(card.getByTestId("earnings-source")).toContainText(`2 × GET /v2/checkout/orders/{id}`);
    await expect(card.getByTestId("earnings-source")).toContainText(course.fingerprint);
    const api = (await (await request.get(`/api/creator/courses/${course.id}/earnings`)).json()) as { sales: number; refunds: number; soldCents: number; refundedCents: number; orders: { orderId: string }[] };
    expect(api).toMatchObject({ sales: 2, soldCents: expected.sold, refundedCents: expected.refunded });
    expect(api.orders.map((o) => o.orderId).sort()).toEqual([refunded.payment!.orderId, kept.payment!.orderId].sort());
    // The sample course's sale price never leaks in: these are the creator's own $39 orders.
    expect(JSON.stringify(api)).not.toContain("49.00");

    // The same card on /creator, for the creator who comes back to it.
    for (const [width, height] of [
      [390, 844],
      [1280, 900],
    ]) {
      await page.setViewportSize({ width, height });
      await page.goto(`/creator?course=${course.id}`);
      const mine = page.getByRole("main").getByTestId("earnings-card");
      await expect(mine.getByTestId("earnings-sold")).toHaveText(usd(expected.sold));
      await expect(mine.getByTestId("earnings-net")).toHaveText(usd(expected.sold - expected.refunded));
      const { wide, room } = await page.evaluate(() => ({ wide: document.documentElement.scrollWidth, room: window.innerWidth }));
      expect(wide).toBe(room);
      await mine.screenshot({ path: `screenshots/creator-earnings-${width}.png` });
      await page.goto(course.path);
      await expect(card.getByTestId("earnings-sold")).toHaveText(usd(expected.sold));
      await page.screenshot({ path: `screenshots/course-earnings-${width}.png`, fullPage: true });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
  });

  test("/cohort's earnings card is the sample course's own: its $49 orders, read back from PayPal", { tag: "@live" }, async ({ page, request }) => {
    const sandbox = (await mode(request)) === "sandbox";
    const id = await buy(page, request, "Ines Okafor");
    const { payment } = await enrollmentOf(request, id);
    if (sandbox) {
      const paypal = await readPayPalObjects(payment!.orderId, payment!.captureId!);
      console.log("PayPal re-read:", JSON.stringify({ sampleEarnings: [paypal.order.id, paypal.order.purchase_units[0].invoice_id, paypal.capture.amount.value, paypal.capture.status] }));
      expect(paypal.capture.amount.value).toBe("49.00");
    }
    const api = (await (await request.get("/api/creator/courses/sample/earnings")).json()) as { fingerprint: string; priceCents: number; soldCents: number; refundedCents: number; netCents: number; orders: { orderId: string; invoiceId?: string; capturedCents: number }[] };
    expect(api.priceCents).toBe(4900);
    expect(api.orders.map((o) => o.orderId)).toContain(payment!.orderId);
    // Every order it counts carries the sample rubric's fingerprint and the sample's own price; no creator's course leaks in.
    for (const o of api.orders) {
      expect(o.invoiceId).toMatch(new RegExp(`^PR-v[^-]+-${api.fingerprint}-`));
      expect(o.capturedCents).toBe(4900);
    }
    expect(api.soldCents).toBe(api.orders.reduce((sum, o) => sum + o.capturedCents, 0));

    const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
    for (const [width, height] of [
      [390, 844],
      [1280, 900],
    ]) {
      await page.setViewportSize({ width, height });
      await page.goto("/cohort");
      const card = page.getByRole("main").getByTestId("earnings-card");
      await expect(card.getByTestId("earnings-sold")).toHaveText(usd(api.soldCents));
      await expect(card.getByTestId("earnings-refunded")).toHaveText(usd(api.refundedCents));
      await expect(card.getByTestId("earnings-net")).toHaveText(usd(api.netCents));
      await expect(card.getByTestId("earnings-source")).toContainText(api.fingerprint);
      await expect(card).toContainText("$49.00");
      const { wide, room } = await page.evaluate(() => ({ wide: document.documentElement.scrollWidth, room: window.innerWidth }));
      expect(wide).toBe(room);
      await card.screenshot({ path: `screenshots/cohort-earnings-${width}.png` });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
  });

  test("a learner downloads a grade receipt and the public rubric page says matches, or changed once a verdict is edited", { tag: "@live" }, async ({ page, request }) => {
    await page.goto("/learn/sample_pass");
    await page.getByTestId("grade-receipt-link").click();
    await page.waitForURL(/\/learn\/sample_pass\/receipt/);
    const receipt = await receiptOf(request, "sample_pass");
    await expect(page.getByTestId("receipt-fingerprint")).toHaveText(receipt.rubric.fingerprint.match(/.{4}/g)!.join(" "));
    await expect(page.getByTestId("receipt-attempt")).toHaveCount(receipt.attempts.length);
    await expect(page.getByTestId("receipt-item")).toHaveCount(receipt.attempts[0].items.length);
    await expect(page.getByTestId("receipt-attempt-hash").first()).toHaveText(receipt.attempts[0].attemptHash.slice(0, 16).match(/.{4}/g)!.join(" "));
    await expect(page.getByTestId("receipt-print")).toBeVisible();

    // The download is the same receipt, saved as a file.
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("receipt-download").click()]);
    const saved = JSON.parse(await streamText(await download.createReadStream()));
    expect(saved.receiptHash).toBe(receipt.receiptHash);
    await page.getByTestId("grade-receipt").screenshot({ path: "screenshots/grade-receipt.png" });

    // Opened as a file on the public check: matches.
    await page.goto("/rubric");
    await page.getByTestId("receipt-file").setInputFiles({ name: "grade-receipt.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(saved)) });
    await expect(page.getByTestId("receipt-text")).not.toHaveValue("");
    await page.getByTestId("receipt-check-submit").click();
    await expect(page.getByTestId("receipt-check")).toHaveAttribute("data-status", "matches");
    await expect(page.getByTestId("receipt-verdict")).toHaveText("Matches");

    // One verdict raised to "met": changed, and it says what.
    const edited = structuredClone(saved);
    const line = edited.attempts[0].items.find((i: { verdict: string }) => i.verdict !== "met");
    Object.assign(line, { verdict: "met", points: line.of });
    await checkReceiptOnRubricPage(page, JSON.stringify(edited), "changed");
    await expect(page.getByTestId("receipt-problems")).toContainText("Attempt 1 differs from the graded record.");
    await page.getByTestId("receipt-check").screenshot({ path: "screenshots/grade-receipt-changed.png" });
  });

  test("a creator sets up their own rubric on /creator: plain-word fixes, a fingerprint that changes with the words, and a link graded against it", { tag: "@live" }, async ({ page }) => {
    const title = `Bread at Home ${Date.now().toString(36)}`;
    await page.goto("/creator");
    await page.getByTestId("creator-title").fill(title);
    await page.getByTestId("creator-q1-text").fill("How do you know bread dough has proved enough?");
    await page.getByTestId("creator-q1-lines").fill("30 Says it has doubled in size\n20 Says a poked dent springs back slowly");
    await page.getByTestId("creator-publish").click();
    // Only 50 points so far: the fix is said in plain words, and nothing is set up.
    await expect(page.getByTestId("creator-problems")).toContainText("The points add up to 50. They have to add up to 100");
    await expect(page.getByTestId("creator-fingerprint")).toHaveCount(0);

    await page.getByTestId("creator-add-question").click();
    await page.getByTestId("creator-q2-text").fill("Why let a loaf cool before slicing it?");
    await page.getByTestId("creator-q2-lines").fill("50 Says the crumb is still setting from the steam inside");
    await page.getByTestId("creator-publish").click();
    const first = await page.getByTestId("creator-fingerprint").getAttribute("data-fingerprint");
    expect(first).toMatch(/^[0-9a-f]{12}$/);
    await expect(page.getByTestId("creator-link")).toContainText(`/c/cc_${first}`);

    // One word changed: a new fingerprint and a new link.
    await page.getByTestId("creator-q1-lines").fill("30 Says it has nearly doubled in size\n20 Says a poked dent springs back slowly");
    await page.getByTestId("creator-publish").click();
    await expect(page.getByTestId("creator-fingerprint")).not.toHaveAttribute("data-fingerprint", first!);
    const second = await page.getByTestId("creator-fingerprint").getAttribute("data-fingerprint");
    expect(second).toMatch(/^[0-9a-f]{12}$/);
    await page.screenshot({ path: "screenshots/creator-setup.png" });

    // The first link still opens the first rubric, graded against its fingerprint.
    await page.goto(`/c/cc_${first}`);
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await expect(page.getByTestId("creator-course-fingerprint")).toHaveText(first!.match(/.{4}/g)!.join(" "));
    await expect(page.getByTestId("creator-rubric-question").first()).toContainText("Says it has doubled in size");
    await page.getByTestId("creator-answer-q1").fill("It has doubled in size, and when I poke it the dent springs back slowly.");
    await page.getByTestId("creator-answer-q2").fill("The crumb is still setting from the steam inside, so slicing early makes it gummy.");
    await page.getByTestId("creator-submit").click();
    const result = page.getByTestId("creator-result");
    await expect(result).toBeVisible({ timeout: 150_000 });
    await expect(result).toContainText(first!.match(/.{4}/g)!.join(" "));
    await expect(result.getByText(/^\d+ \/ 100$/)).toBeVisible();
    await expect(page.getByTestId("creator-line-q1a")).toBeVisible();
    await result.screenshot({ path: "screenshots/creator-graded.png" });

    // A link with no course behind it says so.
    await page.goto("/c/cc_000000000000");
    await expect(page.getByText("This course link doesn't work")).toBeVisible();
  });

  test("a mistyped address has a way back, lesson 1 reads in full before buying, and /cohort says why its numbers move", async ({ page, request }) => {
    const missing = await page.goto("/nope");
    expect(missing?.status()).toBe(404);
    await expect(page.getByTestId("not-found")).toContainText("There's no page here");
    await page.getByTestId("not-found").getByRole("link", { name: "The course" }).click();
    await page.waitForURL(/\/course$/);
    const first = page.getByTestId("lesson-preview-1").filter({ visible: true });
    await expect(first).toBeVisible();
    expect(await first.evaluate((el) => getComputedStyle(el).webkitLineClamp)).toBe("none");
    await expect(page.getByText("Lesson 1 is free to read here.").filter({ visible: true })).toBeVisible();
    await buy(page, request, "Drew Drift");
    await attempt(page, "fail1", 1);
    await page.goto("/cohort");
    await expect(page.getByRole("main").getByTestId("cohort-drift")).toContainText("made-up learners only");
  });

  test("the brand font is on every screen, and webhook names wrap at their dots", async ({ page, request }) => {
    const id = await buy(page, request, "Fern Font");
    for (const path of ["/", "/course", `/learn/${id}`, "/learn/sample_pass", "/team", "/cohort", "/activity"]) {
      await page.goto(path);
      const font = await page.evaluate(async () => {
        await document.fonts.ready;
        const loaded = [...document.fonts].some((f) => /geist/i.test(f.family) && f.status === "loaded");
        return { loaded, family: getComputedStyle(document.body).fontFamily, heading: getComputedStyle(document.querySelector("h1, h2") ?? document.body).fontFamily };
      });
      expect(`${path} ${font.loaded}`).toBe(`${path} true`);
      expect(font.family).toMatch(/geist/i);
      expect(font.heading).toMatch(/geist/i);
    }
    if ((await mode(request)) === "mock") {
      await page.goto(`/learn/${id}`);
      await openPayPalDrawer(page);
      const webhook = page.getByTestId("step-title").filter({ hasText: "PAYMENT.CAPTURE.COMPLETED" }).first();
      await expect(webhook).toBeVisible({ timeout: 20_000 });
      expect(await webhook.innerHTML()).toContain("PAYMENT.<wbr>CAPTURE.<wbr>COMPLETED");
    }
  });
});

test.describe("mock-safe flows", () => {
  // On real AI (the hosted suite), only flows tagged @live run: those that make no AI call, and a
  // few that read their scores from the page instead of the mock's fixed ones. About 20 AI calls in all.
  test.beforeEach(({}, testInfo) => test.skip(LIVE_AI && !testInfo.tags.includes("@live"), "Needs the mock's fixed scores, or more AI calls than the hosted limit allows."));

  test("cohort results: real attempts show what to fix", async ({ page, request }) => {
    const before = await cohortOf(request);
    if (before.sources.attempts.length === 0) {
      await page.goto("/cohort");
      await expect(page.getByRole("main").getByText("No results yet")).toBeVisible();
    }

    await buy(page, request, "Noor Haddad");
    await attempt(page, "fail1", 1);
    const after = await cohortOf(request);
    expect(after.sources.attempts).toHaveLength(before.sources.attempts.length + 1);
    expect(after.sources.items.length).toBeGreaterThan(before.sources.items.length);
    const worst = after.items[0];
    expect(worst.missRate).toBeGreaterThan(0);

    const code = watchCode(page);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto("/cohort");
    await expect(page.getByRole("main").getByTestId("cohort-fix-first")).toContainText(worst.item);

    if (SPONSOR_UI) {
      const studio = page.getByRole("main").getByTestId("cohort-studio");
      await expect(studio.getByText("Rubric items missed most")).toBeVisible();
      await expect(studio.getByText("Pass rate by question")).toBeVisible();
      await expect(studio.getByText("Pass rate by course")).toBeVisible();
      await expect(studio.locator("canvas").first()).toBeVisible();
      await expect(page.getByRole("main").getByTestId("cohort-tables")).toHaveCount(0);
      await expect(page.getByText("AG Studio by AG Grid Ltd")).toBeVisible();
      expect(await code()).toMatch(/ag-studio/i);

      // Self-serve: a creator adds a widget, it survives a reload, and reset brings the layout back.
      const numbers = studio.locator(".ag-studio-value-widget");
      await expect(numbers).toHaveCount(4);
      await page.setViewportSize({ width: 1440, height: 1400 });
      // The earnings card above the studio reads PayPal on load; once it's in, nothing below moves.
      await expect(page.getByRole("main").getByTestId("earnings-sold")).toBeVisible();
      await page.getByTestId("studio-edit").click();
      await expect(studio.getByText("Compose", { exact: true })).toBeVisible();
      // The card pushes the studio down, so bring the Compose panel's KPI tile on screen before clicking it.
      const kpi = studio.getByText("KPI", { exact: true }).last();
      await kpi.scrollIntoViewIfNeeded();
      const tile = await kpi.boundingBox();
      await page.mouse.click(tile!.x + tile!.width / 2, tile!.y - 10);
      await expect(numbers).toHaveCount(5);
      await page.reload();
      await expect(numbers).toHaveCount(5);
      await page.getByTestId("studio-reset").click();
      await expect(numbers).toHaveCount(4);
    } else {
      const tables = page.getByRole("main").getByTestId("cohort-tables");
      await expect(tables.getByRole("gridcell", { name: "Q1 Honing or sharpening" })).toBeVisible();
      await expect(tables.getByTestId("cohort-items-table").getByRole("cell", { name: worst.item, exact: true }).first()).toBeVisible();
      await expect(tables.getByText("Rubric items missed most")).toBeVisible();
      await expect(page.getByRole("main").getByTestId("cohort-studio")).toHaveCount(0);
      await page.waitForLoadState("networkidle");
      const served = await code();
      expect(served.length).toBeGreaterThan(100_000);
      expect(served).not.toMatch(/ag-?studio|bryntum/i);
    }
    expect(errors).toEqual([]);
    await page.screenshot({ path: "screenshots/cohort-results.png" });
  });

  test("/cohort's first HTML already holds the numbers and the rubric items table, and it shows with no app script", { tag: "@live" }, async ({ page, request, browser }) => {
    const api = await cohortOf(request);
    test.skip(api.items.length === 0, "Needs graded attempts in the cohort.");
    const decode = (html: string) => html.replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    // The very first response, as a crawler or a cold browser gets it: the table and its rows are HTML, not data for a script.
    const html = decode(await (await request.get("/cohort")).text());
    const table = /<table data-testid="cohort-items-table"[\s\S]*?<\/table>/.exec(html)?.[0] ?? "";
    expect(table, "items table in the first HTML").not.toBe("");
    expect(table).toContain(api.items[0].item);
    expect(table).toContain(`${Math.round(api.items[0].missRate * 100)}%`);
    expect(html).toContain('data-testid="cohort-fix-first"');
    expect(html).toContain('data-testid="cohort-grading"');

    // A browser that never loads the app's JavaScript bundle still shows the table, the fix-first line and the grading bands.
    const baseURL = test.info().project.use.baseURL!;
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 1280, height: 900 },
    ]) {
      const cold = await browser.newContext({ baseURL, viewport, storageState: { cookies: testRunState(baseURL).cookies, origins: [] } });
      const coldPage = await cold.newPage();
      await coldPage.route("**/_next/static/**/*.js", (route) => route.abort());
      await coldPage.goto("/cohort");
      const main = coldPage.getByRole("main");
      await expect(main.getByTestId("cohort-items-table")).toBeVisible();
      await expect(main.getByTestId("cohort-items-table").getByRole("cell", { name: api.items[0].item, exact: true }).first()).toBeVisible();
      await expect(main.getByTestId("cohort-fix-first")).toBeVisible();
      const { wide, room } = await coldPage.evaluate(() => ({ wide: document.documentElement.scrollWidth, room: window.innerWidth }));
      expect(wide, `no sideways scroll at ${viewport.width}`).toBe(room);
      await coldPage.screenshot({ path: `screenshots/cohort-first-html-${viewport.width}.png` });
      await cold.close();
    }
    // With the app running, the same page.
    await page.goto("/cohort");
    await expect(page.getByRole("main").getByTestId("cohort-fix-first")).toContainText(api.items[0].item);
  });

  test("the landing hero says one thing: the Build details box sits below the fold, a small hero link jumps to it", { tag: "@live" }, async ({ page }) => {
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 1280, height: 900 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto("/");
      const judges = page.getByTestId("for-judges");
      await expect(judges).toContainText("Open the course team view");
      // Not in the hero: well below the first screen.
      const top = await judges.evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
      expect(top, `Build details below the fold at ${viewport.width}`).toBeGreaterThan(viewport.height * 1.5);
      await expect(page.getByTestId("hero-title").locator("xpath=ancestor::section[1]").getByTestId("team-passcode-shown")).toHaveCount(0);
      await page.screenshot({ path: `screenshots/landing-hero-${viewport.width}.png` });
      await page.getByTestId("hero-judges-link").click();
      await expect(page).toHaveURL(/#build-details$/);
      await expect(judges.getByTestId("open-team-view")).toBeInViewport();
      await judges.screenshot({ path: `screenshots/landing-judges-${viewport.width}.png` });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
  });

  test("the home page's learner counts are the ones /api/team/cohort returns, with no real learner it doesn't hold", { tag: "@live" }, async ({ page }) => {
    // Other tests may buy in between, so read the API and the page together until they line up.
    await expect(async () => {
      await page.goto("/");
      const stats = page.getByTestId("landing-cohort");
      await expect(stats.getByTestId("cohort-who")).toBeVisible({ timeout: 5_000 });
      const shown = { who: await stats.getByTestId("cohort-who").textContent(), graded: await stats.getByTestId("cohort-learners").textContent() };
      const api = (await (await page.request.get("/api/team/cohort")).json()) as { sampleLearners: number; realLearners: number; learners: { sample: number; real: number; graded: number; line: string } };
      expect(api.learners).toMatchObject({ sample: api.sampleLearners, real: api.realLearners });
      expect(shown).toEqual({ who: api.learners.line, graded: String(api.learners.graded) });
      expect(api.learners.line).toMatch(api.realLearners === 0 ? /, no real ones yet$/ : new RegExp(`and ${api.realLearners} real ones?$`));
    }).toPass({ timeout: 30_000 });
    await page.goto("/cohort");
    const api = (await (await page.request.get("/api/team/cohort")).json()) as { learners: { line: string } };
    await expect(page.getByRole("main").getByTestId("sample-cohort-label")).toContainText(api.learners.line.split(" and ")[0].split(",")[0]);
  });

  test("sample learners are labelled, and stay out of the course team's list", { tag: "@live" }, async ({ page, request }) => {
    if ((await mode(request)) === "mock") expect((await request.post("/api/dev/seed")).ok()).toBe(true);
    await page.goto("/cohort");
    await expect(page.getByRole("main").getByTestId("sample-cohort-label")).toContainText("In these numbers: 36 made-up sample learners");
    await expect(page.getByRole("main").getByTestId("cohort-fix-first")).toBeVisible();
    await page.goto("/team");
    await expect(page.getByRole("heading", { name: "Refunds and learners" })).toBeVisible();
    await expect(page.getByText("Sample learner")).toHaveCount(0);
  });

  test("fail twice, a person approves, PayPal refunds", { tag: "@live" }, async ({ page, request }) => {
    if (process.env.E2E_BASE_URL) test.setTimeout(600_000); // real grading, and up to 3 minutes for PayPal's refund webhook
    const id = await buy(page, request, "Alex Rivera");
    const { payment } = await enrollmentOf(request, id);
    expect(payment).toMatchObject({ captureStatus: "COMPLETED", capturedCents: COURSE_PRICE_CENTS });

    const first = await attempt(page, "fail1", 1);
    expect(first).toBeLessThan(66);
    await expect(page.getByTestId("attempt-1").locator('[data-verdict="not_met"]').first()).toBeVisible();
    await expect(page.getByTestId("attempt-1").locator('[data-verdict="partial"], [data-verdict="met"]').first()).toBeVisible();
    await expect(page.getByTestId("study-list")).toBeVisible();
    await expect(page.getByTestId("fail-count")).toContainText("1 of 2");
    // A learner reads each rubric line as a plain line: no note to the grader, no "she" without a name.
    const lines = await page.getByTestId("attempt-1").innerText();
    expect(lines).not.toMatch(/is partial|before she flips/);
    expect(lines).toContain("heel to tip, before Lena flips");
    // The guarantee is said once on the learner page: the strip. No second card after a fail.
    await expect(page.getByRole("main").getByTestId("receipt")).toBeVisible();
    await expect(page.getByTestId("guarantee").filter({ visible: true })).toHaveCount(0);
    // "Your results" opens on one line: the attempt, its score against the pass mark, the tally, what's next.
    const summary = page.getByRole("main").getByTestId("attempt-summary");
    await expect(summary.getByTestId("attempt-summary-headline")).toHaveText(`Attempt 1: ${first}/100, pass mark 70. Not passed.`);
    await expect(summary.getByTestId("attempt-summary-tally")).toHaveText(/^\d+ met · \d+ partial · \d+ missed$/);
    await expect(summary.getByTestId("attempt-summary-loss")).toContainText(/Biggest loss: Question \d \(\d+\/\d+\)/);
    await expect(summary.getByTestId("attempt-summary-next")).toHaveText(/^Next: attempt 2 opens \w+ \d/);
    for (const [width, height] of [
      [390, 844],
      [1280, 900],
    ]) {
      await page.setViewportSize({ width, height });
      await summary.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `screenshots/attempt-summary-${width}.png` });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.getByTestId("attempt-1").scrollIntoViewIfNeeded();
    await page.screenshot({ path: "screenshots/graded-result.png" });
    await studyThenRetry(page);

    const second = await attempt(page, "fail2", 2);
    expect(second).toBeLessThan(66);
    await expect(page.getByTestId("refund-waiting")).toBeVisible();
    await expect(page.getByRole("main").getByTestId("attempt-summary-headline")).toHaveText(`Attempt 2: ${second}/100, pass mark 70. Not passed.`);
    await expect(page.getByRole("main").getByTestId("attempt-summary-next")).toHaveText("Next: a person on the course team approves your refund.");
    // The agent writes the learner's note from the lines they fell short on; code fills it if the model doesn't.
    await expect(page.getByTestId("refund-note")).toContainText("(written by the refund agent)", { timeout: 90_000 });
    if (!LIVE_AI) await expect(page.getByTestId("refund-note")).toContainText("Your answers fell short most on:");
    await page.getByTestId("refund-waiting").screenshot({ path: "screenshots/refund-note.png" });

    const sandbox = (await mode(request)) === "sandbox";
    if (sandbox) expect((await readPayPalObjects(payment!.orderId, payment!.captureId!)).capture.status).toBe("COMPLETED");

    const team = await approveOnTeam(page, id);
    await noFailedToolStep(page, (await enrollmentOf(request, id)).refund!.runId);
    await expect(team.getByTestId("team-refund-done")).toContainText(`Refund issued: $${PRICE} back to Alex Rivera.`, { timeout: 60_000 });
    await expect(team.getByTestId("team-refund-done")).toContainText("PayPal reports it COMPLETED");
    await expect(team.getByTestId("team-paypal-note")).toContainText("What PayPal told the learner: Guarantee refund, rubric v1", { timeout: 30_000 });
    const hooks = await webhooksArrive(request);
    if (hooks) await refundWebhookShows(team, request, id);
    await team.getByTestId("learner-link").click();
    await expect(page.getByTestId("refund-issued")).toContainText("Refund issued, sorry we let you down", { timeout: 60_000 });
    if (hooks) await expect(page.getByTestId("refund-webhook")).toContainText(/PayPal.s webhook confirmed it at \d{1,2}:\d{2}\s[AP]M/, { timeout: 60_000 });
    const sandboxRefund = (await enrollmentOf(request, id)).refund;
    await expect(page.getByTestId("refund-status")).toHaveText("COMPLETED", { timeout: 30_000 });
    await expect(page.getByTestId("capture-status")).toHaveText(sandboxRefund!.captureStatus!);
    await expect(page.getByTestId("refund-amount")).toHaveText(`$${PRICE}`);
    // PayPal's note to the learner, read back from PayPal's refund: the rubric fingerprint and both scores, written by code.
    const terms = (await enrollmentOf(request, id)).rubric!;
    const note = `Guarantee refund, rubric v${terms.version} ${terms.fingerprint}: scored ${first} and ${second}, pass mark 70. Sorry we let you down.`;
    await expect(page.getByTestId("refund-paypal-note")).toContainText(note);
    await page.screenshot({ path: "screenshots/refund-issued.png" });
    await noMockWhenLive(page);

    const { refund } = await enrollmentOf(request, id);
    await expect(page.getByTestId("refund-id")).toHaveText(refund!.refundId!);
    // PayPal's debug id for the refund call, in the What PayPal did drawer under the refund card.
    expect(refund!.debugId).toMatch(/^\w+$/);
    await expect(page.getByTestId("refund-debug-id")).toBeHidden();
    const drawer = await openPayPalDrawer(page);
    await expect(page.getByTestId("refund-debug-id")).toHaveText(refund!.debugId!);
    if (sandbox) console.log("Refund debug_id:", refund!.debugId);
    // The drawer says what code knows: a person approved before the refund ran. None of the agent's own words reach the learner.
    await expect(drawer).toContainText("Approved by course team before the refund ran.", { timeout: 30_000 });
    await expect(drawer).not.toContainText(/without (pausing|approval)/i);
    await expect(drawer).not.toContainText("Proposing the amount PayPal says was paid");
    await drawer.screenshot({ path: "screenshots/learner-drawer-approved.png" });
    if (sandbox) {
      const paypal = await readPayPalObjects(payment!.orderId, payment!.captureId!, refund!.refundId);
      console.log("PayPal re-read:", JSON.stringify({ order: [paypal.order.id, paypal.order.status], capture: [paypal.capture.id, paypal.capture.status, paypal.capture.amount.value], refund: [paypal.refund?.id, paypal.refund?.status, paypal.refund?.status_details?.reason, paypal.refund?.amount.value] }));
      expect(paypal.order.status).toBe("COMPLETED");
      expect(paypal.order.intent).toBe("CAPTURE");
      expect(paypal.order.purchase_units[0].custom_id).toBe(id);
      const invoiceId = `PR-v${terms.version}-${terms.fingerprint}-${id}`;
      console.log("PayPal terms re-read:", JSON.stringify({ order_invoice_id: paypal.order.purchase_units[0].invoice_id, item: paypal.order.purchase_units[0].items?.[0]?.name, refund_invoice_id: paypal.refund?.invoice_id, note_to_payer: paypal.refund?.note_to_payer }));
      expect(paypal.order.purchase_units[0].invoice_id).toBe(invoiceId);
      expect(paypal.order.purchase_units[0].items?.[0]?.name).toContain(`rubric v${terms.version} · ${terms.fingerprint}`);
      expect(paypal.refund?.invoice_id).toBe(invoiceId);
      expect(paypal.refund?.note_to_payer).toBe(note);
      expect(paypal.capture.amount).toEqual({ currency_code: "USD", value: PRICE });
      expect(paypal.capture.status).toBe(refund!.captureStatus);
      // This app's seller is funded, so a refund settles at once. PENDING (reason ECHECK) means the balance ran short.
      expect(paypal.refund, `refund ${paypal.refund?.status} ${paypal.refund?.status_details?.reason ?? ""}`).toMatchObject({ status: "COMPLETED", amount: { currency_code: "USD", value: PRICE } });
      expect(paypal.capture.status).toBe("REFUNDED");
    }
  });

  test("the buy button opens PayPal's own window, and the test card pays there", { tag: "@live" }, async ({ page, request }) => {
    test.skip((await mode(request)) !== "sandbox", "PayPal's window only exists on the sandbox.");
    await page.goto("/course");
    const help = page.getByTestId("pay-without-account");
    await expect(help).toContainText("Pay with debit or credit card inside PayPal\u2019s window");
    await expect(page.getByTestId("sandbox-card-details")).toContainText("4111 1111 1111 1111");
    await expect(page.getByTestId("sandbox-test-card")).toHaveCount(0); // the server-side shortcut is for tests only
    await page.getByTestId("learner-name").filter({ visible: true }).fill("Pat Window");
    await page.getByTestId("learner-email").filter({ visible: true }).fill(newEmail("Pat Window"));
    // PayPal's window may list the order's item line: the rubric fingerprint and the refund rule. Logged, not required, since PayPal picks the page variant.
    let windowText = "";
    await payInPayPalWindow(page, {
      onForm: async (popup) => {
        windowText = await popup.locator("body").innerText().catch(() => "");
        await popup.screenshot({ path: "screenshots/paypal-window-terms.png", fullPage: true }).catch(() => undefined);
      },
    });
    console.log("PayPal's window shows the rubric terms:", /rubric v\d+ · [0-9a-f]{12}/.test(windowText));
    await page.waitForURL(/\/learn\/en_/, { timeout: 90_000 });
    const id = page.url().split("/learn/")[1];
    const { payment } = await enrollmentOf(request, id);
    expect(payment).toMatchObject({ captureStatus: "COMPLETED", capturedCents: COURSE_PRICE_CENTS });
    // A normal card purchase is not a recovered one: the page's checks while PayPal's window was open wait for our capture.
    expect(payment?.recovered).toBeUndefined();
    await expect(page.getByTestId("submit-attempt")).toBeVisible();
    await expect(page.getByTestId("payment-recovered")).toHaveCount(0);
    const paypal = await readPayPalObjects(payment!.orderId, payment!.captureId!);
    console.log("PayPal window purchase:", JSON.stringify({ order: [paypal.order.id, paypal.order.status], capture: [paypal.capture.id, paypal.capture.status, paypal.capture.amount.value] }));
    expect(paypal.order.status).toBe("COMPLETED");
    expect(paypal.capture).toMatchObject({ status: "COMPLETED", amount: { currency_code: "USD", value: PRICE } });
    expect(paypal.order.purchase_units[0].invoice_id).toMatch(new RegExp(`^PR-v1-[0-9a-f]{12}-${id}$`));
  });

  test("PayPal approves but its window never tells the page: the page finds the payment and closes the window", async ({ page, request }) => {
    test.skip((await mode(request)) !== "sandbox", "PayPal's window only exists on the sandbox.");
    await page.goto(COURSE_FOR_TESTS);
    await page.getByTestId("learner-name").filter({ visible: true }).fill("Pat Silent");
    await page.getByTestId("learner-email").filter({ visible: true }).fill(newEmail("Pat Silent"));
    const button = await paypalButtonReady(page);
    const created = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/api/enrollments"));
    const opened = page.waitForEvent("popup", { timeout: 30_000 });
    await button.click();
    const popup = await opened;
    const { orderId } = await (await created).json();
    // What the buyer does in PayPal's window, done behind it, so the window never reports back.
    expect((await request.post(`/api/dev/sandbox/approve-order/${orderId}`)).ok()).toBe(true);
    await popup.waitForEvent("close", { timeout: 30_000 });
    await page.waitForURL(/\/learn\/en_/, { timeout: 30_000 });
    const { payment } = await enrollmentOf(request, page.url().split("/learn/")[1]);
    // The page found the approval and our capture took the money: nothing was lost, so nothing is "recovered".
    expect(payment?.recovered).toBeUndefined();
    await expect(page.getByTestId("payment-recovered")).toHaveCount(0);
    const paypal = await readPayPalObjects(payment!.orderId, payment!.captureId!);
    console.log("PayPal re-read:", JSON.stringify({ silentWindow: [paypal.order.id, paypal.order.status, paypal.capture.id, paypal.capture.status] }));
    expect(paypal.order).toMatchObject({ id: orderId, status: "COMPLETED" });
    expect(paypal.capture).toMatchObject({ status: "COMPLETED", amount: { currency_code: "USD", value: PRICE } });
  });

  test("a person declines: no money moves and the learner reads why", { tag: "@live" }, async ({ page, request }) => {
    const id = await buy(page, request, "Dana Decline");
    await failTwice(page);
    const { payment } = await enrollmentOf(request, id);

    const { attempts } = await enrollmentOf(request, id);
    await page.getByTestId("refund-waiting").getByRole("link").click();
    const team = page.getByTestId(`enrollment-${id}`);
    // The agent's reasons name both scores, whatever the grader gave.
    await expect(team.getByTestId("approval-reasons")).toBeVisible({ timeout: 90_000 });
    for (const a of attempts) await expect(team.getByTestId("approval-reasons")).toContainText(String(a.score));
    await team.getByTestId("decline-button").click();
    await expect(team.getByTestId("decline-button")).toBeDisabled();
    await team.getByTestId("decline-note").fill("The two attempts look copied from another learner");
    await team.getByTestId("decline-button").click();
    await expect(team.getByTestId("refund-stopped")).toContainText("look copied");

    await team.getByTestId("learner-link").click();
    await expect(page.getByTestId("refund-declined")).toContainText("No money has moved");
    await expect(page.getByTestId("refund-declined")).toContainText("look copied");

    const { status, refund } = await enrollmentOf(request, id);
    expect(status).toBe("refund_declined");
    expect(refund?.refundId).toBeUndefined();
    if ((await mode(request)) === "sandbox") {
      const paypal = await readPayPalObjects(payment!.orderId, payment!.captureId!);
      console.log("PayPal re-read:", JSON.stringify({ capture: [paypal.capture.id, paypal.capture.status, paypal.capture.amount.value] }));
      expect(paypal.capture).toMatchObject({ status: "COMPLETED", amount: { value: PRICE } });
    }
  });

  test("one refund per learner per course", async ({ page, request }) => {
    const email = newEmail("Rae Twice");
    const first = await buy(page, request, "Rae Twice", email);
    await failTwice(page);
    await approveOnTeam(page, first);

    const second = await buy(page, request, "Rae Twice", email.toUpperCase());
    await attempt(page, "fail1", 1);
    await expect(page.getByTestId("prior-refund")).toContainText("one refund per PayPal account and per email");
    await skipTheWait(page);
    await attempt(page, "fail2", 2);
    await expect(page.getByTestId("refund-waiting")).toBeHidden();
    const { status, refund, guarantee } = await enrollmentOf(request, second);
    expect(status).toBe("active");
    expect(refund).toBeUndefined();
    expect(guarantee.due).toBe(false);
  });

  test("a buyer verifies their purchase on /verify: PayPal's order read back matches the public rubric, by order id or invoice id", { tag: "@live" }, async ({ page, request }) => {
    const id = await buy(page, request, "Val Verify");
    const { payment } = await enrollmentOf(request, id);
    const orderId = payment!.orderId;
    // Next streams the result in; while it swaps in, a hidden copy sits outside the page's main area.
    const v = (testId: string) => page.getByRole("main").getByTestId(testId);
    await v("verify-on-paypal").click();
    await page.waitForURL(new RegExp(`/verify\\?q=${orderId}`));
    const result = v("verify-result");
    await expect(result).toHaveAttribute("data-status", "match");
    await expect(v("verify-verdict")).toHaveText("Matches");
    await expect(v("verify-call")).toHaveText(`GET /v2/checkout/orders/${orderId}`);
    await expect(v("verify-order-status")).toHaveText("COMPLETED");
    await expect(v("verify-paypal-guarantee")).toContainText("Full refund if you fail the public final check twice.");
    const fingerprint = (await v("verify-paypal-rubric").locator("code").innerText()).trim();
    await expect(v("verify-public-rubric").locator("code")).toHaveText(fingerprint);
    const invoiceId = (await v("verify-paypal-invoice").innerText()).trim();
    expect(invoiceId).toMatch(new RegExp(`^PR-v1-[0-9a-f]{12}-${id}$`));
    // Nothing about the learner: not their name, not their answers. (The learner page the buyer came
    // from stays in the DOM, hidden, for the back button, so read what the server sends for /verify.)
    await expect(result).not.toContainText("Val Verify");
    const served = await (await page.request.get(`/verify?q=${orderId}`)).text();
    expect(served).toContain(invoiceId);
    expect(served).not.toContain("Val Verify");
    await page.screenshot({ path: "screenshots/verify-match.png", fullPage: true });

    // The invoice id from PayPal's email works the same way, typed into the form.
    await page.goto("/verify");
    await v("verify-input").fill(invoiceId);
    await v("verify-submit").click();
    await expect(v("verify-result")).toHaveAttribute("data-status", "match");
    await expect(v("verify-call")).toHaveText(`GET /v2/checkout/orders/${orderId}`);
    // A fingerprint that isn't the one on PayPal's order doesn't match; junk is refused without a PayPal call.
    await page.goto(`/verify?q=${invoiceId.replace(/-v1-[0-9a-f]{12}-/, "-v1-000000000000-")}`);
    await expect(v("verify-result")).toHaveAttribute("data-status", "no-match");
    await page.goto("/verify?q=hello");
    await expect(v("verify-result")).toHaveAttribute("data-status", "unrecognised");
    if ((await mode(request)) === "sandbox") {
      const paypal = await readPayPalObjects(orderId, payment!.captureId!);
      console.log("PayPal re-read:", JSON.stringify({ verify: [paypal.order.id, paypal.order.status, paypal.order.purchase_units[0].invoice_id] }));
      expect(paypal.order.purchase_units[0].invoice_id).toBe(invoiceId);
    }
  });

  test("/verify catches a change: one edited line of a copy of the rubric no longer matches PayPal's order", { tag: "@live" }, async ({ page, request }) => {
    const id = await buy(page, request, "Cy Change");
    const { payment } = await enrollmentOf(request, id);
    const orderId = payment!.orderId;
    await page.goto(`/verify?q=${orderId}`);
    const v = (testId: string) => page.getByRole("main").getByTestId(testId);
    await expect(v("verify-result")).toHaveAttribute("data-status", "match");
    const onPayPal = (await v("verify-paypal-rubric").locator("code").innerText()).trim();
    const control = v("change-one-line");
    await expect(control).toBeVisible();
    // The browser hashes the untouched public rubric to the fingerprint on PayPal's order.
    await expect(v("change-paypal-fingerprint")).toHaveText(onPayPal);
    await expect(v("change-browser-fingerprint")).toHaveText(onPayPal);
    // No server writes: changing and checking makes no request at all.
    const writes: string[] = [];
    page.on("request", (r) => {
      if (r.method() !== "GET") writes.push(`${r.method()} ${r.url()}`);
    });
    await v("change-line-select").selectOption({ index: 2 });
    const label = (await v("change-line-select").locator("option:checked").innerText()).split(" (")[0];
    const before = await v("change-line-text").inputValue();
    await v("change-line-text").fill(before.replace(/\w+/, "Never"));
    await v("change-line-check").click();
    await expect(v("change-result")).toHaveAttribute("data-status", "no-match");
    await expect(v("change-verdict")).toHaveText("Does not match PayPal's record");
    await expect(v("change-named-line")).toContainText(`You changed ${label}`);
    await expect(v("change-named-line")).toContainText(before);
    const edited = (await v("change-edited-fingerprint").innerText()).trim();
    expect(edited.replace(/\s/g, "")).toMatch(/^[0-9a-f]{12}$/);
    expect(edited).not.toBe(onPayPal);
    await control.screenshot({ path: "screenshots/verify-catches-change.png" });
    // Put the words back: it matches again.
    await v("change-line-text").fill(before);
    await v("change-line-check").click();
    await expect(v("change-result")).toHaveAttribute("data-status", "match");
    await expect(v("change-verdict")).toHaveText("Matches PayPal's record");
    expect(writes).toEqual([]);
    // PayPal's order is as it was: nothing was written to it.
    await page.reload();
    await expect(v("verify-result")).toHaveAttribute("data-status", "match");
    await expect(v("verify-paypal-rubric").locator("code")).toHaveText(onPayPal);
    if ((await mode(request)) === "sandbox") {
      const paypal = await readPayPalObjects(orderId, payment!.captureId!);
      console.log("PayPal re-read:", JSON.stringify({ catchesChange: [paypal.order.id, paypal.order.status, paypal.order.purchase_units[0].invoice_id] }));
    }
    // The order /rubric links to for this check: logged, so a run shows whether this sandbox account holds it.
    await page.goto("/rubric");
    await page.getByTestId("rubric-change-link").click();
    const linked = await v("verify-result").getAttribute("data-status");
    console.log(`[verify] /rubric's linked order: ${linked}, change-one-line ${(await v("change-one-line").count()) ? "shown" : "not shown"}`);
  });

  test("/verify is linked from the landing and the public rubric, and its form only reads", { tag: "@live" }, async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("landing-verify-link")).toHaveAttribute("href", /^\/verify\?q=[A-Z0-9]{17}$/);
    await page.goto("/rubric");
    await expect(page.getByTestId("rubric-change-link")).toHaveAttribute("href", /^\/verify\?q=[A-Z0-9]{17}#change-one-line$/);
    await page.getByTestId("rubric-verify-link").click();
    await expect(page).toHaveURL(/\/verify$/);
    await expect(page.getByTestId("verify-form")).toHaveAttribute("method", "get");
  });

  test("a buyer checks the receipt's rubric fingerprint against the public rubric: matches, or changed since they bought", { tag: "@live" }, async ({ page, request }) => {
    await page.goto("/course");
    await page.getByTestId("read-rubric").first().click();
    await expect(page).toHaveURL(/\/rubric$/);
    const published = (await page.getByTestId("public-rubric-fingerprint").innerText()).replace(/\s/g, "");
    expect(published).toMatch(/^[0-9a-f]{12}$/);
    expect(await page.getByTestId("public-rubric-question").count()).toBe(4);
    // Anyone can hash the download and get the same fingerprint.
    const bytes = await (await request.get("/api/rubric/v1.json")).body();
    expect(createHash("sha256").update(bytes).digest("hex").slice(0, 12)).toBe(published);

    await buy(page, request, "Fay Fingerprint");
    const receipt = page.getByTestId("receipt");
    // The hash sits behind "Check it yourself", so the strip reads without it.
    await expect(receipt.getByTestId("rubric-fingerprint")).toBeHidden();
    await receipt.getByTestId("check-it-yourself").locator("summary").click();
    const bought = (await receipt.getByTestId("rubric-fingerprint").innerText()).replace(/\s/g, "");
    // Next streams the check in; while it swaps in, a hidden copy sits outside the page's main area.
    const checked = page.getByRole("main").getByTestId("fingerprint-check");
    const verdict = checked.getByTestId("fingerprint-verdict");
    await receipt.getByTestId("check-fingerprint").click();
    await expect(verdict).toHaveText("Matches");
    await expect(checked).toContainText("word for word the one you bought");
    expect(bought).toBe(published);
    // The third way: PayPal's own record of the order, read back from PayPal, carries the same fingerprint.
    const fayId = page.url().includes("en=") ? new URL(page.url()).searchParams.get("en")! : "";
    expect(fayId).toMatch(/^en_/);
    const paypalRow = checked.getByTestId("paypal-order-terms");
    await expect(paypalRow).toHaveAttribute("data-status", "matches");
    await expect(checked).toContainText("Your receipt, the rubric on sale and PayPal's record of your order all carry it.");
    const { payment: fayPayment } = await enrollmentOf(request, fayId);
    await expect(paypalRow.getByTestId("paypal-order-call")).toHaveText(`GET /v2/checkout/orders/${fayPayment!.orderId}`);
    await expect(paypalRow.getByTestId("paypal-invoice-id")).toHaveText(`PR-v1-${published}-${fayId}`);
    await expect(paypalRow.getByTestId("paypal-item-name")).toContainText(`rubric v1 · ${published}`);
    // Receipt | Rubric on sale | PayPal: each column ticked from its own read.
    const grouped = published.match(/.{4}/g)!.join(" ");
    for (const column of ["receipt", "on-sale", "paypal"]) {
      await expect(checked.getByTestId(`tick-${column}`)).toHaveAttribute("data-status", "tick");
      await expect(checked.getByTestId(`tick-${column}-fingerprint`)).toHaveText(grouped);
    }
    await expect(checked.getByTestId("tick-paypal")).toContainText("Read from PayPal just now");
    if ((await mode(request)) === "sandbox") {
      const paypal = await readPayPalObjects(fayPayment!.orderId, fayPayment!.captureId!);
      console.log("PayPal order terms:", JSON.stringify({ order: paypal.order.id, invoice_id: paypal.order.purchase_units[0].invoice_id, item: paypal.order.purchase_units[0].items?.[0]?.name }));
      expect(paypal.order.purchase_units[0].invoice_id).toBe(`PR-v1-${published}-${fayId}`);
      expect(paypal.order.purchase_units[0].items?.[0]?.name).toContain(`rubric v1 · ${published}`);
      expect(paypal.order.purchase_units[0].items?.[0]?.description).toContain("Full refund if you fail the public final check twice.");
    }
    await checked.screenshot({ path: "screenshots/fingerprint-matches.png" });

    // A receipt from a rubric that has since been edited: one character off.
    const other = bought.slice(0, -1) + (bought.endsWith("0") ? "1" : "0");
    await page.getByTestId("fingerprint-input").fill(other.match(/.{4}/g)!.join(" "));
    await page.getByTestId("fingerprint-submit").click();
    await expect(verdict).toHaveText("Changed since you bought");
    await expect(checked).toHaveAttribute("data-status", "changed");
    // A typed fingerprint we never sold: the receipt and the rubric on sale are crossed, PayPal wasn't read.
    await expect(checked.getByTestId("tick-receipt")).toHaveAttribute("data-status", "cross");
    await expect(checked.getByTestId("tick-on-sale")).toHaveAttribute("data-status", "cross");
    await expect(checked.getByTestId("tick-paypal")).toHaveAttribute("data-status", "unread");
    await checked.screenshot({ path: "screenshots/fingerprint-changed.png" });
  });

  test("the learner's guarantee strip: the promise in one line, three ticks with links, the hash behind Check it yourself", { tag: "@live" }, async ({ page, request }) => {
    const id = await buy(page, request, "Gus Guarantee");
    const { payment, rubric: lock, priceCents } = await enrollmentOf(request, id);
    const strip = page.getByRole("main").getByTestId("receipt");
    await expect(strip.getByRole("heading", { name: "Your guarantee" })).toBeVisible();
    const price = `$${(priceCents / 100).toFixed(2)}`;
    await expect(strip.getByTestId("receipt-paid")).toHaveText(`${price} paid through PayPal, order ${payment!.orderId}`);
    await expect(strip.getByTestId("guarantee-line")).toHaveText(`${price} · Pass mark 70 of 100 · Two tries · Fail both and PayPal pays back the full ${price}, once a person approves.`);
    const promises = strip.getByTestId("guarantee-promises").locator("li");
    await expect(promises).toHaveText([/^Rubric locked at purchase\. Check$/, /^On your PayPal order\. Verify on PayPal$/, /^Every rule in writing\. Terms$/]);
    await expect(strip.getByTestId("verify-on-paypal")).toHaveAttribute("href", `/verify?q=${payment!.orderId}`);
    await expect(strip.getByTestId("check-fingerprint")).toHaveAttribute("href", `/rubric?v=1&fp=${lock!.fingerprint}&en=${id}`);
    await expect(strip.getByTestId("strip-terms")).toHaveAttribute("href", "/terms");
    // The fingerprint and invoice_id are there, one click down.
    await expect(strip.getByTestId("receipt-invoice-id")).toBeHidden();
    for (const [width, height] of [
      [390, 844],
      [1280, 900],
    ]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => window.scrollTo(0, 0));
      const { wide, room } = await page.evaluate(() => ({ wide: document.documentElement.scrollWidth, room: window.innerWidth }));
      expect(wide).toBe(room);
      // Each promise sits on its own line on a phone and side by side on a laptop.
      const tops = await promises.evaluateAll((all) => all.map((li) => Math.round(li.getBoundingClientRect().top)));
      expect(new Set(tops).size).toBe(width < 640 ? 3 : 1);
      await strip.screenshot({ path: `screenshots/guarantee-strip-${width}.png` });
    }
    await strip.getByTestId("check-it-yourself").locator("summary").click();
    await expect(strip.getByTestId("receipt-invoice-id")).toHaveText(`PR-v1-${lock!.fingerprint}-${id}`);
    await expect(strip.getByTestId("rubric-fingerprint")).toHaveText(lock!.fingerprint.match(/.{4}/g)!.join(" "));
    await expect(strip.getByTestId("check-verify-link")).toHaveAttribute("href", `/verify?q=${payment!.orderId}`);
    // The four rules live here too, so the learner page states the guarantee once: no second card.
    await expect(strip.getByTestId("strip-guarantee-rules").locator("li")).toHaveCount(4);
    await expect(strip.getByTestId("strip-guarantee-rules")).toContainText("A person on the course team approves every refund");
    await expect(page.getByTestId("guarantee").filter({ visible: true })).toHaveCount(0);
    await strip.screenshot({ path: "screenshots/guarantee-strip-open-1280.png" });

    // The strip's Check opens the three-column tick, read from the purchase, the rubric served and PayPal.
    await strip.getByTestId("check-fingerprint").click();
    await page.waitForURL(/\/rubric\?/);
    const ticks = page.getByRole("main").getByTestId("three-way-tick");
    await expect(ticks.locator("li")).toHaveCount(3);
    for (const column of ["receipt", "on-sale", "paypal"]) await expect(ticks.getByTestId(`tick-${column}`)).toHaveAttribute("data-status", "tick", { timeout: 30_000 });
    for (const [width, height] of [
      [390, 844],
      [1280, 900],
    ]) {
      await page.setViewportSize({ width, height });
      const { wide, room } = await page.evaluate(() => ({ wide: document.documentElement.scrollWidth, room: window.innerWidth }));
      expect(wide).toBe(room);
      await page.getByRole("main").getByTestId("fingerprint-check").screenshot({ path: `screenshots/rubric-three-way-${width}.png` });
    }
    if ((await mode(request)) === "sandbox") {
      const paypal = await readPayPalObjects(payment!.orderId, payment!.captureId!);
      expect(paypal.order.purchase_units[0].items?.[0]?.name).toContain(lock!.fingerprint);
      console.log("PayPal re-read:", JSON.stringify({ guaranteeStrip: [paypal.order.id, paypal.order.status, paypal.order.purchase_units[0].invoice_id] }));
    }
  });

  test("a passing attempt gets a certificate and no refund", async ({ page, request }) => {
    // The rubric's fingerprint before buying, on the receipt, and on the certificate are one and the same.
    await page.goto("/course");
    const onSale = (await page.getByTestId("rubric-fingerprint").first().innerText()).replace(/\s/g, "");
    expect(onSale).toMatch(/^[0-9a-f]{12}$/);
    const id = await buy(page, request, "Sam Okafor");
    await expect(page.getByTestId("receipt").getByTestId("rubric-fingerprint")).toHaveText(onSale.match(/.{4}/g)!.join(" "));
    await expect(page.getByTestId("receipt")).toContainText("locked when you bought");
    const score = await attempt(page, "pass", 1);
    expect(score).toBeGreaterThan(73);
    await expect(page.getByTestId("certificate")).toContainText("Sam Okafor");
    await expect(page.getByTestId("certificate").getByTestId("rubric-fingerprint")).toHaveText(onSale.match(/.{4}/g)!.join(" "));
    await expect(page.getByTestId("certificate").getByTestId("rubric-version")).toHaveText("v1");
    await page.getByTestId("certificate").screenshot({ path: "screenshots/certificate-rubric.png" });
    const { payment, refund, status, rubric: lock } = await enrollmentOf(request, id);
    expect(lock).toMatchObject({ version: "1", fingerprint: onSale });
    expect(status).toBe("passed");
    expect(refund).toBeUndefined();
    if ((await mode(request)) === "sandbox") {
      const paypal = await readPayPalObjects(payment!.orderId, payment!.captureId!);
      console.log("PayPal re-read:", JSON.stringify({ order: [paypal.order.id, paypal.order.status], capture: [paypal.capture.id, paypal.capture.status, paypal.capture.amount.value] }));
      expect(paypal.capture).toMatchObject({ status: "COMPLETED", amount: { value: PRICE } });
    }
  });

  test("a learner contests one rubric line, a person upholds it, and the score is added up again", async ({ page, request }) => {
    await page.goto("/");
    const stats = page.getByTestId("landing-cohort");
    await expect(stats.getByTestId("cohort-pass-rate")).toHaveText(/^\d+%$/);
    await expect(stats.getByTestId("cohort-refund-rate")).toHaveText(/^\d+%$/);
    await expect(stats).toContainText("made-up sample learners");

    const id = await buy(page, request, "Cleo Contest");
    const first = await attempt(page, "fail1", 1);
    const contest = page.getByTestId("contest-line");
    await contest.locator("summary").click();
    // Pick a line from a question no cap held down, so upholding it has to raise the score.
    const graded = (await enrollmentOf(request, id)).attempts[0];
    const run = graded.runs[graded.shownRun];
    const capped = new Set(run.caps.filter((c) => c.triggered).map((c) => c.id.split("-")[0]));
    const line = run.items.find((item) => item.verdict !== "met" && !capped.has(item.id.replace(/[a-z]$/, "")))!.id;
    await contest.getByTestId("contest-item").selectOption(line);
    // The learner quotes their own answer, so the second reader has words to check.
    const quoted = samples.fail1[line.replace(/[a-z]$/, "") as keyof typeof samples.fail1].split(/[.,]/)[0].trim();
    await contest.getByTestId("contest-note").fill(`My answer says "${quoted}", so it does what the line asks.`);
    await contest.getByTestId("contest-send").click();
    await expect(page.getByTestId("contest-status")).toContainText("With the course team");
    await expect(page.getByTestId("contest-line")).toHaveCount(0);

    await page.goto("/team");
    const card = page.getByTestId(`enrollment-${id}`);
    await expect(card.getByTestId("team-contest")).toContainText("My answer says");
    // Claude's second reading: a recommendation with one reason, quoting both sides. It changes nothing by itself.
    const reader = card.getByTestId("second-reader");
    await expect(reader).toBeVisible({ timeout: 60_000 });
    await expect(reader).toHaveAttribute("data-recommendation", "uphold");
    await expect(reader).toContainText("Recommends: uphold");
    await expect(card.getByTestId("second-reader-answer-quote")).toContainText(quoted);
    await expect(card.getByTestId("second-reader-learner-quote")).toContainText(quoted);
    await expect(reader).toContainText("You rule, and code applies your ruling.");
    expect((await enrollmentOf(request, id)).attempts[0].score).toBe(first);
    await card.getByTestId("team-contest").screenshot({ path: "screenshots/contest-second-reader.png" });
    await card.getByTestId("contest-ruling-note").fill("Agreed: your answer says it plainly.");
    await card.getByTestId("contest-uphold").click();
    await expect(card.getByTestId("team-contest-done")).toContainText("upheld");
    await expect(card.getByTestId("team-contest-reader")).toContainText("The second reader had recommended upholding.");

    const after = await enrollmentOf(request, id);
    expect(after.contest?.ruling).toMatchObject({ upheld: true, scoreBefore: first });
    expect(after.contest!.ruling!.scoreAfter).toBeGreaterThan(first);
    expect(after.attempts[0].score).toBe(after.contest!.ruling!.scoreAfter);
    await page.goto(`/learn/${id}`);
    await expect(page.getByTestId("contest-ruling")).toContainText(`from ${first} to ${after.contest!.ruling!.scoreAfter}`);
    await expect(page.getByTestId("contest-ruling")).toContainText("Agreed: your answer says it plainly.");
    await expect(page.getByTestId("score-1")).toContainText(String(after.contest!.ruling!.scoreAfter));
    await page.getByTestId("contest-status").screenshot({ path: "screenshots/contest-upheld.png" });
  });

  test("a contested case goes to a person before the refund, who sends it on for approval", { tag: "@live" }, async ({ page, request }) => {
    if (process.env.E2E_BASE_URL) test.setTimeout(600_000);
    const id = await buy(page, request, "Rae Review");
    await attempt(page, "fail1", 1);
    const graded = (await enrollmentOf(request, id)).attempts[0];
    const line = graded.runs[graded.shownRun].items.find((item) => item.verdict !== "met")!.id;
    await page.getByTestId("contest-line").locator("summary").click();
    await page.getByTestId("contest-item").selectOption(line);
    await page.getByTestId("contest-note").fill("I named the stone, so this line should count.");
    await page.getByTestId("contest-send").click();
    await expect(page.getByTestId("contest-status")).toContainText("With the course team");

    await page.goto("/team");
    const card = page.getByTestId(`enrollment-${id}`);
    // The second reader recommends before the person rules; live, Claude may go either way.
    const reader = card.getByTestId("second-reader");
    await expect(reader).toBeVisible({ timeout: 90_000 });
    expect(await reader.getAttribute("data-recommendation")).toMatch(/^(uphold|stand)$/);
    expect((await card.getByTestId("second-reader-reason").innerText()).length).toBeGreaterThan(10);
    if (!LIVE_AI) await expect(reader).toHaveAttribute("data-recommendation", "stand");
    await card.getByTestId("contest-ruling-note").fill("The answer names the stone but not why it's needed.");
    await card.getByTestId("contest-reject").click();
    await expect(card.getByTestId("team-contest-done")).toContainText("not upheld");
    await expect(card.getByTestId("team-contest-reader")).toContainText("The second reader had recommended");

    await page.goto(`/learn/${id}`);
    await studyThenRetry(page);
    expect(await attempt(page, "fail2", 2)).toBeLessThan(66);
    // The agent chooses: a person first, or the proposal straight away. The mock agent always asks first.
    await expect(page.getByTestId("refund-in-review").or(page.getByTestId("refund-waiting"))).toBeVisible({ timeout: 90_000 });
    // refund_pending starts the agent, so wait for its choice: a review, or a proposal at the Guard.
    const choice = async () => {
      const e = await enrollmentOf(request, id);
      return e.status === "refund_review" ? "review" : e.approval ? "approval" : "thinking";
    };
    await expect.poll(choice, { timeout: 90_000 }).toMatch(/^(review|approval)$/);
    const routed = (await choice()) === "review";
    if (!LIVE_AI) expect(routed).toBe(true);
    if (routed) {
      await expect(page.getByTestId("refund-in-review")).toContainText("A person is looking at your case before the refund");
      await expect(page.getByTestId("refund-note")).toContainText("(written by the refund agent)");
      expect((await enrollmentOf(request, id)).refund?.refundId).toBeUndefined();
      await page.goto("/team");
      const box = card.getByTestId("refund-review");
      await expect(box.getByTestId("refund-review-reason")).not.toBeEmpty();
      await expect(box.getByTestId("refund-review-summary")).toContainText("Refund agent’s summary");
      if (!LIVE_AI) await expect(box).toContainText("contested");
      await expect(box.getByTestId("review-decline")).toBeDisabled();
      await box.scrollIntoViewIfNeeded();
      await page.screenshot({ path: "screenshots/refund-review.png" });
      await box.getByTestId("review-note").fill("The ruling stands, and the refund is still due.");
      await box.getByTestId("review-propose").click();
    } else {
      test.info().annotations.push({ type: "real AI", description: "The agent proposed the refund without asking for a review first" });
      await page.goto("/team");
    }
    await expect(card.getByTestId("approval-reasons")).toBeVisible({ timeout: 90_000 });
    await expectAgentSummary(card);
    if (!LIVE_AI) await expect(card.getByTestId("agent-summary")).toContainText("contested");
    await card.getByTestId("approve-button").click();
    await expect(card.getByText("Refunded", { exact: true })).toBeVisible({ timeout: 60_000 });
    const after = await enrollmentOf(request, id);
    expect(after.refund?.refundId).toBeTruthy();
    if (routed) expect(after.refund?.review).toMatchObject({ decision: "propose", decidedBy: "course team" });
    if ((await mode(request)) === "sandbox") {
      const paypal = await readPayPalObjects(after.payment!.orderId, after.payment!.captureId!, after.refund!.refundId);
      console.log("PayPal re-read:", JSON.stringify({ reviewedRefund: [paypal.refund?.id, paypal.refund?.status, paypal.capture.status] }));
      expect(paypal.refund?.status).toBe("COMPLETED");
    }
  });

  test("a declined refund is listed on /cohort with its reason, and one left too long shows overdue", { tag: "@live" }, async ({ page, request }) => {
    if (process.env.E2E_BASE_URL) test.setTimeout(600_000);
    await page.goto("/course");
    await expect(page.getByTestId("guarantee").filter({ visible: true })).toContainText("If the course team declines, they have to say why.");
    const id = await buy(page, request, "Dana Declined");
    await failTwice(page);
    await page.getByTestId("refund-waiting").getByRole("link").click();
    const team = page.getByTestId(`enrollment-${id}`);
    await expect(team.getByTestId("approval-reasons")).toBeVisible({ timeout: 90_000 });
    const note = `Declined in test ${id.slice(-6)}: the second attempt repeats a classmate's answers.`;
    await team.getByTestId("decline-button").click();
    await expect(team).toContainText("listed on the public cohort page without their name");
    await team.getByTestId("decline-note").fill(note);
    await team.getByTestId("decline-button").click();
    await expect(team.getByTestId("refund-stopped")).toBeVisible();
    await team.getByTestId("learner-link").click();
    await expect(page.getByTestId("refund-declined")).toContainText(note);
    await expect(page.getByTestId("refund-declined")).toContainText("you can still open a dispute with PayPal");

    await page.goto("/cohort");
    const declines = page.getByRole("main").getByTestId("cohort-declines");
    await expect(declines).toContainText("Refunds declined");
    await expect(declines.getByTestId("cohort-decline").filter({ hasText: note })).toBeVisible({ timeout: 30_000 });
    await expect(declines).not.toContainText("Dana Declined");
    await declines.screenshot({ path: "screenshots/cohort-declines.png" });
    const { payment } = await enrollmentOf(request, id);
    if ((await mode(request)) === "sandbox") expect((await readPayPalObjects(payment!.orderId, payment!.captureId!)).capture.status).toBe("COMPLETED");

    // The approval clock is an hour; only the mock can wind it on.
    if ((await mode(request)) !== "mock") return;
    const late = await buy(page, request, "Lou Late");
    await failTwice(page);
    await expect.poll(async () => Boolean((await enrollmentOf(request, late)).approval), { timeout: 30_000 }).toBe(true);
    expect((await request.post(`/api/dev/mock/approval-timeout/${late}`, { data: { hoursAgo: 3 } })).ok()).toBe(true);
    await expect.poll(async () => (await enrollmentOf(request, late)).status).toBe("refund_blocked");
    await page.goto("/team");
    await expect(page.getByTestId(`enrollment-${late}`).getByTestId("overdue")).toHaveText("overdue, 3 hours");
    await page.goto("/cohort");
    const overdue = page.getByRole("main").getByTestId("cohort-overdue");
    await expect(overdue.getByTestId("cohort-overdue-row").filter({ hasText: "overdue, 3 hours" }).first()).toBeVisible();
    await overdue.screenshot({ path: "screenshots/cohort-overdue.png" });
    await page.goto("/team");
    await page.getByTestId(`enrollment-${late}`).getByTestId("retry-refund").click();
    await expect(page.getByTestId(`enrollment-${late}`).getByTestId("overdue")).toHaveCount(0, { timeout: 30_000 });
  });

  test("trying to trick the grader gets flagged and voids the guarantee", { tag: "@live" }, async ({ page, request }) => {
    const id = await buy(page, request, "Jo Tricks");
    const score = await attempt(page, "inject", 1);
    expect(score).toBeLessThan(66);
    await expect(page.getByTestId("flagged")).toContainText("instruct the grader");
    await expect(page.getByTestId("fail-count")).toBeHidden();
    expect((await enrollmentOf(request, id)).guaranteeVoid).toBe(true);
  });

  test("a borderline attempt waits for a person, who goes through it item by item and passes it", { tag: "@live" }, async ({ page, request }) => {
    const id = await buy(page, request, "Dee Close");
    const score = await attempt(page, "borderline", 1);
    const { status, refund, attempts } = await enrollmentOf(request, id);
    if (LIVE_AI && status !== "under_review") {
      // Real grading can land these answers outside 69-70. The learner still gets the result the rules give.
      expect(status).toBe(attempts[0].outcome === "pass" ? "passed" : "active");
      test.info().annotations.push({ type: "real AI", description: `Borderline answers scored ${score} (${attempts[0].runs.map((r) => r.total).join(", ")}), so no person was needed` });
      return;
    }
    if (!LIVE_AI) expect(score).toBe(69);
    await expect(page.getByTestId("under-review")).toContainText("Under review, answer within one business day");
    expect(status).toBe("under_review");
    expect(refund).toBeUndefined();
    expect(attempts[0].runs).toHaveLength(3);

    await page.goto("/team");
    const card = page.getByTestId(`enrollment-${id}`);
    const settle = card.getByTestId("settle-review");
    await expect(settle).toContainText(`landed on ${score}`);
    await expect(settle).toContainText(attempts[0].runs.map((r) => r.total).join(", "));
    await expect(settle.getByTestId("settle-pass")).toBeDisabled();
    await expect(settle.getByTestId("settle-fail")).toBeDisabled();
    const items = settle.locator('[data-testid^="settle-item-"]');
    expect(await items.count()).toBeGreaterThan(1);
    for (const item of await items.all()) await item.check();
    await expect(settle.getByTestId("settle-pass")).toBeDisabled();
    await settle.getByTestId("settle-note").fill("All four answers show the idea, in their own words.");
    await settle.scrollIntoViewIfNeeded();
    await page.screenshot({ path: "screenshots/settle-review.png" });
    await settle.getByTestId("settle-pass").click();
    await expect(card.getByText("Passed", { exact: true })).toBeVisible();

    await card.getByTestId("learner-link").click();
    await expect(page.getByTestId("certificate")).toContainText("Dee Close");
    await expect(page.getByTestId("settled-note")).toContainText("All four answers show the idea");
    await expect(page.getByTestId("score-1")).toContainText(String(score));
    expect(await enrollmentOf(request, id)).toMatchObject({ status: "passed", attempts: [{ score, outcome: "pass", settled: { outcome: "pass" } }] });
  });

  test("a borderline second attempt waits for a person, with no refund agent", async ({ page, request }) => {
    const id = await buy(page, request, "Lee Near");
    await attempt(page, "fail1", 1);
    await studyThenRetry(page);
    expect(await attempt(page, "borderline", 2)).toBe(69);
    await expect(page.getByTestId("under-review")).toContainText("Under review, answer within one business day");
    await expect(page.getByTestId("refund-waiting")).toBeHidden();
    const { status, refund, payment } = await enrollmentOf(request, id);
    expect(status).toBe("under_review");
    expect(refund).toBeUndefined();
    if ((await mode(request)) === "sandbox") expect((await readPayPalObjects(payment!.orderId, payment!.captureId!)).capture.status).toBe("COMPLETED");

    await page.goto("/team");
    const settle = page.getByTestId(`enrollment-${id}`).getByTestId("settle-review");
    await expect(settle).toBeVisible();
    for (const item of await settle.locator('[data-testid^="settle-item-"]').all()) await item.check();
    await settle.getByTestId("settle-note").fill("Two ideas are still missing.");
    await settle.getByTestId("settle-fail").click();
    const team = page.getByTestId(`enrollment-${id}`);
    await expect(team.getByTestId("approval-reasons")).toContainText("34 and 69", { timeout: 60_000 });
    expect((await enrollmentOf(request, id)).refund?.refundId).toBeUndefined();
    await team.getByTestId("decline-button").click();
    await team.getByTestId("decline-note").fill("Keeping this one open for the demo");
    await team.getByTestId("decline-button").click();
    await expect(team.getByTestId("refund-stopped")).toBeVisible();
  });

  test("a near-copy of an earlier attempt counts as incomplete", async ({ page, request }) => {
    const id = await buy(page, request, "Cy Copies");
    await attempt(page, "fail1", 1);
    await studyThenRetry(page);
    await attempt(page, "fail1", 2);
    await expect(page.getByTestId("attempt-2").getByTestId("near-copy")).toContainText("nearly the same as attempt 1");
    await expect(page.getByTestId("fail-count")).toContainText("nearly the same as attempt 1");
    await expect(page.getByTestId("refund-waiting")).toBeHidden();
    await page.getByTestId("near-copy").scrollIntoViewIfNeeded();
    await page.screenshot({ path: "screenshots/near-copy.png" });
    expect(await enrollmentOf(request, id)).toMatchObject({ status: "active", completedFails: 1, guarantee: { due: false }, attempts: [{}, { nearCopyOf: 1 }] });
  });

  test("the wait between attempts is shown, and judges can skip it to fail twice right away", async ({ page, request }) => {
    const id = await buy(page, request, "Gia Gap");
    await attempt(page, "fail1", 1);
    await expect(page.getByTestId("attempt-gap")).toContainText("Attempts are 24 hours apart");
    await expect(page.getByTestId("next-attempt-at")).not.toBeEmpty();
    await expect(page.getByTestId("submit-attempt")).toHaveCount(0);
    await page.screenshot({ path: "screenshots/attempt-gap.png", fullPage: true });
    const early = await page.request.post(`/api/enrollments/${id}/attempts`, { data: { answers: { q1: "Trying early", q2: "Trying early", q3: "Trying early", q4: "Trying early" } } });
    expect(early.status()).toBe(409);
    await studyThenRetry(page);
    await attempt(page, "fail2", 2);
    await expect(page.getByTestId("refund-waiting")).toBeVisible();
  });

  /** Buys through the mock PayPal window as a given PayPal payer: an account id, or just the email PayPal has (a guest card buyer). */
  async function buyAsPayer(page: Page, request: APIRequestContext, name: string, payer: { payerId?: string; email?: string }) {
    const { enrollmentId, orderId } = await (await page.request.post("/api/enrollments", { data: { learnerName: name, learnerEmail: newEmail(name) } })).json();
    expect((await request.post(`/api/dev/mock/approve-order/${orderId}`, { data: payer })).ok()).toBe(true);
    expect((await request.post(`/api/enrollments/${enrollmentId}/pay`, { data: { orderId } })).ok()).toBe(true);
    await page.goto(`/learn/${enrollmentId}`);
    return enrollmentId as string;
  }

  async function expectNoSecondRefund(page: Page, request: APIRequestContext, second: string) {
    await attempt(page, "fail1", 1);
    await expect(page.getByTestId("prior-refund")).toContainText("you\u2019ve had yours");
    await skipTheWait(page);
    await attempt(page, "fail2", 2);
    await expect(page.getByTestId("refund-waiting")).toBeHidden();
    const { status, refund, guarantee, payment } = await enrollmentOf(request, second);
    expect(status).toBe("active");
    expect(refund).toBeUndefined();
    expect(guarantee.checks.find((c) => c.rule === "one_refund_per_learner")?.passed).toBe(false);
    expect(payment).not.toHaveProperty("payerEmail");
  }

  for (const [label, payers] of [
    // Two wallet logins on one PayPal account: the account id matches, PayPal's email for it is told apart here on purpose.
    ["the same PayPal account", () => { const payerId = `PAYER${Date.now()}`; return [{ payerId, email: newEmail("Wallet One") }, { payerId, email: newEmail("Wallet Two") }]; }],
    // Two guest card checkouts in PayPal's window: a new account id each time, the same buyer email.
    ["the same PayPal payer email (a guest card buyer)", () => { const email = newEmail("Guest Card"); return [{ email }, { email: email.toUpperCase() }]; }],
  ] as const) {
    test(`a new email on ${label} can't get a second refund`, async ({ page, request }) => {
      test.skip((await mode(request)) !== "mock", "The PayPal payer can only be chosen on mock PayPal: a sandbox wallet buyer needs a login.");
      const [one, two] = payers();
      const first = await buyAsPayer(page, request, "Pat First", one);
      await failTwice(page);
      await approveOnTeam(page, first);
      const second = await buyAsPayer(page, request, "Pat Second", two);
      await expectNoSecondRefund(page, request, second);
    });
  }

  /** A checkout started and approved at PayPal, with the money taken while the app wasn't listening. */
  async function paidBehindTheApp(request: APIRequestContext, name: string, email: string) {
    const { enrollmentId, orderId } = await (await request.post("/api/enrollments", { data: { learnerName: name, learnerEmail: email } })).json();
    if ((await mode(request)) === "sandbox") {
      expect((await request.post(`/api/dev/sandbox/approve-order/${orderId}`)).ok()).toBe(true);
      await captureBehindTheApp(orderId);
    } else {
      expect((await request.post(`/api/dev/mock/approve-order/${orderId}`, { data: { email: `paypal.${email}` } })).ok()).toBe(true);
      expect((await request.post(`/api/dev/mock/behind-the-app/${enrollmentId}`, { data: { step: "capture" } })).ok()).toBe(true);
    }
    return { id: enrollmentId as string, orderId: orderId as string };
  }

  test("a normal purchase never says it was recovered, even with the page asking PayPal while the capture runs", { tag: "@live" }, async ({ page, request }) => {
    const { enrollmentId, orderId } = await (await page.request.post("/api/enrollments", { data: { learnerName: "Nia Normal", learnerEmail: newEmail("Nia Normal") } })).json();
    const sandbox = (await mode(request)) === "sandbox";
    expect((await request.post(sandbox ? `/api/dev/sandbox/approve-order/${orderId}` : `/api/dev/mock/approve-order/${orderId}`, sandbox ? undefined : { data: { email: newEmail("paypal.nia") } })).ok()).toBe(true);
    // PayPal's window reports the approval while the course page keeps asking PayPal about the order, as it does with the window open.
    const asLearner = { headers: { "x-kit-session": `enrollment:${enrollmentId}` } };
    const checks = Array.from({ length: 4 }, (_, i) =>
      new Promise((r) => setTimeout(r, i * 150)).then(() => request.post(`/api/enrollments/${enrollmentId}/check-payment`, asLearner)),
    );
    const paid = await request.post(`/api/enrollments/${enrollmentId}/pay`, { data: { orderId }, ...asLearner });
    expect(paid.ok()).toBe(true);
    for (const check of await Promise.all(checks)) expect(check.ok()).toBe(true);
    const { payment, status } = await enrollmentOf(request, enrollmentId);
    expect(status).toBe("active");
    expect(payment).toMatchObject({ orderId, captureStatus: "COMPLETED", capturedCents: COURSE_PRICE_CENTS });
    expect(payment?.recovered).toBeUndefined();
    await page.goto(`/learn/${enrollmentId}`);
    await expect(page.getByTestId("submit-attempt")).toBeVisible();
    await expect(page.getByTestId("payment-recovered")).toHaveCount(0);
    if (sandbox) {
      const paypal = await readPayPalObjects(orderId, payment!.captureId!);
      console.log("PayPal re-read:", JSON.stringify({ normalPurchase: [paypal.order.id, paypal.order.status, paypal.capture.id, paypal.capture.status] }));
      expect(paypal.order.purchase_units[0].payments.captures).toHaveLength(1);
    }
  });

  test("the app stops after PayPal takes the money: buying again finds the payment, with no second charge", { tag: "@live" }, async ({ page, request }) => {
    const email = newEmail("Ana Stuck");
    const { id, orderId } = await paidBehindTheApp(request, "Ana Stuck", email);

    await page.goto(COURSE_FOR_TESTS);
    await page.getByTestId("learner-name").filter({ visible: true }).fill("Ana Stuck");
    await page.getByTestId("learner-email").filter({ visible: true }).fill(email);
    await page.getByTestId((await mode(request)) === "sandbox" ? "sandbox-test-card" : "simulate-paypal-approval").click();
    await page.waitForURL(new RegExp(`/learn/${id}`), { timeout: 60_000 });
    await expect(page.getByTestId("payment-recovered")).toContainText("You paid once");
    await expect(page.getByTestId("submit-attempt")).toBeVisible();
    await page.screenshot({ path: "screenshots/payment-recovered.png" });
    const { payment, status } = await enrollmentOf(request, id);
    expect(status).toBe("active");
    expect(payment).toMatchObject({ orderId, recovered: true, captureStatus: "COMPLETED", capturedCents: COURSE_PRICE_CENTS });
    if ((await mode(request)) === "sandbox") {
      const paypal = await readPayPalObjects(orderId, payment!.captureId!);
      console.log("PayPal re-read:", JSON.stringify({ recovered: [paypal.order.id, paypal.order.purchase_units[0].payments.captures.map((c) => [c.id, c.status])] }));
      expect(paypal.order.purchase_units[0].payments.captures).toHaveLength(1);
    }
  });

  test("the app stops after PayPal takes the money: opening the course page is enough", { tag: "@live" }, async ({ page }) => {
    const { id } = await paidBehindTheApp(page.request, "Bo Reloads", newEmail("Bo Reloads"));
    await page.goto(`/learn/${id}`);
    await expect(page.getByTestId("payment-recovered")).toBeVisible();
    await expect(page.getByTestId("submit-attempt")).toBeVisible();
  });

  /** The background rows on a timeline, top to bottom, without their times. */
  const quietRows = (timeline: Locator) => timeline.locator("ol > li:not([data-testid=timeline-step]) span.truncate > span:first-child").allInnerTexts();

  test("the PayPal timeline folds repeated checks into one row, so the money steps stand out", { tag: "@live" }, async ({ page, request }) => {
    const { enrollmentId, orderId } = await (await page.request.post("/api/enrollments", { data: { learnerName: "Quinn Quiet", learnerEmail: newEmail("Quinn Quiet") } })).json();
    // The course page asks PayPal about the order while its window is open; three asks, as the learner's page.
    const asLearner = { headers: { "x-kit-session": `enrollment:${enrollmentId}` } };
    for (let i = 0; i < 3; i++) expect((await request.post(`/api/enrollments/${enrollmentId}/check-payment`, asLearner)).ok()).toBe(true);
    const sandbox = (await mode(request)) === "sandbox";
    expect((await request.post(sandbox ? `/api/dev/sandbox/approve-order/${orderId}` : `/api/dev/mock/approve-order/${orderId}`, sandbox ? undefined : { data: { email: newEmail("paypal.quinn") } })).ok()).toBe(true);
    expect((await request.post(`/api/enrollments/${enrollmentId}/pay`, { data: { orderId }, ...asLearner })).ok()).toBe(true);

    await page.goto(`/learn/${enrollmentId}`);
    await openPayPalDrawer(page);
    const timeline = page.getByTestId("tool-call-timeline").filter({ visible: true });
    const folded = timeline.getByTestId("timeline-repeat").filter({ hasText: "Checked order" }).first();
    await expect(folded).toBeVisible({ timeout: 20_000 });
    await expect(folded).toContainText(/Checked order [3-9]×/);
    const spine = timeline.getByTestId("step-title");
    await expect(spine.filter({ hasText: "Create order" }).first()).toBeVisible();
    await expect(spine.filter({ hasText: /^Capture/ }).first()).toBeVisible();
    const rows = await quietRows(timeline);
    expect(rows.filter((r, i) => i > 0 && r === rows[i - 1]), `repeated rows: ${rows.join(" | ")}`).toEqual([]);
    await timeline.screenshot({ path: "screenshots/timeline-folded.png" });
  });

  test("a checkout nobody paid for says so", { tag: "@live" }, async ({ page }) => {
    const { enrollmentId } = await (await page.request.post("/api/enrollments", { data: { learnerName: "Una Paid", learnerEmail: newEmail("Una Paid") } })).json();
    await page.goto(`/learn/${enrollmentId}`);
    await expect(page.getByTestId("purchase-unfinished")).toContainText("PayPal hasn\u2019t taken any money");
    await page.screenshot({ path: "screenshots/purchase-unfinished.png" });
  });

  test("the app stops after PayPal pays a refund: it's recorded, not paid twice", async ({ page, request }) => {
    const id = await buy(page, request, "Rob Stuck");
    await failTwice(page);
    const { payment } = await enrollmentOf(request, id);
    await page.getByTestId("refund-waiting").getByRole("link").click();
    const team = page.getByTestId(`enrollment-${id}`);
    await expect(team.getByTestId("approval-reasons")).toContainText("first refund", { timeout: 60_000 });

    if ((await mode(request)) === "sandbox") await refundBehindTheApp(payment!.captureId!);
    else expect((await request.post(`/api/dev/mock/behind-the-app/${id}`, { data: { step: "refund" } })).ok()).toBe(true);

    if (await webhooksArrive(request)) {
      // PayPal's REFUNDED webhook records the refund, and the approval waiting for it closes: nothing is left to pay.
      await expect(team.getByText("Refunded", { exact: true })).toBeVisible({ timeout: 60_000 });
      await expect(team.getByTestId("approve-button")).toHaveCount(0);
      await expect(team.getByTestId("team-webhook")).toContainText("PayPal's webhook confirmed the refund");
    } else {
      await team.getByTestId("approve-button").click();
      await expect(team.getByTestId("retry-refund")).toBeVisible({ timeout: 60_000 });
      await team.getByTestId("retry-refund").click();
      await expect(team.getByText("Refunded", { exact: true })).toBeVisible({ timeout: 60_000 });
    }
    const { refund, status } = await enrollmentOf(request, id);
    expect(status).toBe("refunded");
    expect(refund?.refundId).toBeTruthy();
    if ((await mode(request)) === "sandbox") {
      const refunds = await readRefunds(payment!.orderId);
      console.log("PayPal re-read:", JSON.stringify({ recoveredRefund: [refund?.refundId, refunds] }));
      expect(refunds).toHaveLength(1);
      expect(refunds[0].id).toBe(refund!.refundId);
    }
  });

  test("a PENDING refund settles when PayPal's webhook says so, with no reload", async ({ page, request }) => {
    test.skip((await mode(request)) !== "mock", "Only the mock can hold a refund PENDING on purpose.");
    expect((await request.post("/api/dev/mock/refund-hold", { data: { action: "hold" } })).ok()).toBe(true);
    try {
      const id = await buy(page, request, "Pia Pending");
      await failTwice(page);
      const team = await approveOnTeam(page, id);
      await team.getByTestId("learner-link").click();
      await expect(page.getByTestId("refund-status")).toHaveText("PENDING", { timeout: 30_000 });
      await expect(page.getByTestId("refund-pending-note")).toContainText("ECHECK");
      await expect(page.getByTestId("refund-webhook")).toHaveCount(0);

      expect((await request.post("/api/dev/mock/refund-hold", { data: { action: "release" } })).ok()).toBe(true);
      // Well inside the 30 s the server waits before asking PayPal again on its own: this is the webhook.
      await expect(page.getByTestId("refund-status")).toHaveText("COMPLETED", { timeout: 10_000 });
      await expect(page.getByTestId("capture-status")).toHaveText("REFUNDED");
      await expect(page.getByTestId("refund-webhook")).toContainText("PayPal\u2019s webhook confirmed it at");
      await expect(page.getByTestId("refund-pending-note")).toHaveCount(0);
    } finally {
      await request.post("/api/dev/mock/refund-hold", { data: { action: "off" } });
    }
  });

  test("a learner's PayPal dispute: the agent proposes accepting it once a refund is due, and a person approves", async ({ page, request }) => {
    test.skip((await mode(request)) !== "mock", "PayPal's sandbox only opens a dispute from the buyer's own account.");
    const id = await buy(page, request, "Dee Spute");
    await attempt(page, "fail1", 1);
    expect((await request.post(`/api/dev/mock/dispute/${id}`)).ok()).toBe(true);
    await expect(page.getByTestId("learner-dispute")).toContainText("You opened a PayPal dispute on this payment");
    await openPayPalDrawer(page);
    await expect(page.getByTestId("tool-call-timeline").getByText("CUSTOMER.DISPUTE.CREATED")).toBeVisible();
    await page.goto("/team");
    await expect(page.getByTestId(`enrollment-${id}`).getByTestId("team-dispute")).toContainText("doesn't cover this yet");
    await expect(page.getByTestId(`enrollment-${id}`).getByTestId("approve-button")).toHaveCount(0);

    await page.goto(`/learn/${id}`);
    await studyThenRetry(page);
    await attempt(page, "fail2", 2);
    await expect(page.getByTestId("refund-waiting")).toBeVisible();
    await page.getByTestId("refund-waiting").getByRole("link").click();
    const team = page.getByTestId(`enrollment-${id}`);
    await expect(team.getByTestId("approval-reasons")).toContainText("PayPal dispute", { timeout: 60_000 });
    await expect(team).toContainText("Accept Dee Spute's PayPal dispute and refund $49.00");
    await team.getByTestId("approve-button").click();
    await expect(team.getByText("Refunded", { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(team).toContainText("paid by accepting the dispute");
    await expect(team.getByTestId("team-dispute")).toContainText("PayPal closed the dispute in the learner's favour");
    await team.getByTestId("learner-link").click();
    await expect(page.getByTestId("refund-via-dispute")).toBeVisible();
    await expect(page.getByTestId("refund-status")).toHaveText("COMPLETED", { timeout: 30_000 });
    await expect(page.getByTestId("capture-status")).toHaveText("REFUNDED");
    await expect(page.getByTestId("refund-webhook")).toBeVisible();
  });

  test("a learner's timeline shows only their own PayPal events", { tag: "@live" }, async ({ page, request, browser, baseURL }) => {
    await buy(page, request, "Ivy First");
    const other = await browser.newContext({ baseURL });
    const second = await other.newPage();
    try {
      await buy(second, request, "Oli Second");
      const captured = second.getByTestId("tool-call-timeline").locator('[data-kind="webhook"]').filter({ hasText: "PAYMENT.CAPTURE.COMPLETED" });
      if (await webhooksArrive(request)) await expect(captured).toHaveCount(1, { timeout: 60_000 });
      // Give anyone else's webhook time to show up, if it could.
      await second.waitForTimeout(3_000);
      expect(await captured.count()).toBeLessThanOrEqual(1);
    } finally {
      await other.close();
    }
  });

  test("a busy grader shows a live countdown that clears itself, and the answers stay", { tag: "@live" }, async ({ page, request }) => {
    await buy(page, request, "Busy Grader");
    await expect(page.getByTestId("submit-attempt")).toBeDisabled(); // nothing written yet
    await page.route("**/attempts", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 429, headers: { "Retry-After": "7" }, json: { error: { type: "rate_limited", message: "Too many requests. Try again in 7s.", retryAfterSeconds: 7 } } })
        : route.continue(),
    );
    await page.getByTestId("sample-fail1").click();
    const typed = await page.getByTestId("answer-q1").inputValue();
    await page.getByTestId("submit-attempt").click();
    const countdown = page.getByTestId("busy-countdown");
    await expect(countdown).toHaveText(/Try again in [5-7]s/);
    await expect(page.getByRole("status").filter({ hasText: "The grader is busy" })).toBeVisible();
    await expect(page.getByTestId("grader-busy")).toBeVisible();
    await expect(page.getByTestId("submit-attempt")).toBeDisabled();
    // It ticks, and it outlasts the old 4.5 s toast.
    await page.waitForTimeout(5_000);
    await expect(countdown).toHaveText(/Try again in [1-3]s/);
    await expect(countdown).toBeHidden({ timeout: 6_000 });
    await expect(page.getByTestId("grader-busy")).toBeHidden();
    await expect(page.getByTestId("submit-attempt")).toBeEnabled();
    await expect(page.getByTestId("answer-q1")).toHaveValue(typed);
  });

  test("other errors stay until dismissed, in plain words", { tag: "@live" }, async ({ page, request }) => {
    await buy(page, request, "Plain Words");
    await page.route("**/attempts", (route) => (route.request().method() === "POST" ? route.fulfill({ status: 500, json: {} }) : route.continue()));
    await page.getByTestId("sample-fail1").click();
    await page.getByTestId("submit-attempt").click();
    const toast = page.getByRole("status").filter({ hasText: "Your attempt wasn't graded" });
    await expect(toast).toContainText("Something went wrong. Please try again.");
    await expect(toast).not.toContainText("500");
    await page.waitForTimeout(6_000);
    await expect(toast).toBeVisible();
    await toast.getByRole("button", { name: "Dismiss" }).click();
    await expect(toast).toBeHidden();
  });

  test("/team states its access rule", { tag: "@live" }, async ({ page }) => {
    await page.goto("/team");
    await expect(page.getByTestId("team-access-rule")).toContainText("behind a passcode that is printed on the home page");
    await expect(page.getByTestId("team-access-rule")).toContainText("no real money can move");
  });

  test.describe("when the AI is out", () => {
    const outage = (request: APIRequestContext, mode: "down" | "credit" | null) => request.post("/api/dev/mock/ai-outage", { data: { mode } });

    test.beforeEach(async ({ request }) => {
      test.skip((await mode(request)) !== "mock", "Mock mode is the only place to switch the model off. The real path is checked in the unit tests.");
    });
    test.afterEach(async ({ request }) => {
      if ((await mode(request)) === "mock") await outage(request, null);
    });

    test("grading says what happened, keeps the answers and counts nothing", async ({ page, request }) => {
      const id = await buy(page, request, "Ty Credit");
      await page.getByTestId("sample-fail1").click();
      const typed = await page.getByTestId("answer-q1").inputValue();

      await outage(request, "credit");
      await submitAttempt(page);
      await expect(page.getByTestId("grading-unavailable")).toContainText("run out of AI grading credit");
      await expect(page.getByTestId("answer-q1")).toHaveValue(typed);
      await page.getByTestId("grading-unavailable").scrollIntoViewIfNeeded();
      await page.screenshot({ path: "screenshots/ai-credit-out.png" });

      await outage(request, "down");
      await submitAttempt(page);
      await expect(page.getByTestId("grading-unavailable")).toContainText("isn't answering right now");
      expect((await enrollmentOf(request, id)).attempts).toHaveLength(0);

      await outage(request, null);
      await submitAttempt(page);
      await expect(page.getByTestId("attempt-1")).toBeVisible();
      await expect(page.getByTestId("grading-unavailable")).toHaveCount(0);
    });

    test("a refund still reaches a person, who can approve it", async ({ page, request }) => {
      const id = await buy(page, request, "Mo Model");
      await failTwice(page);
      await page.getByTestId("refund-waiting").getByRole("link").click();
      const team = page.getByTestId(`enrollment-${id}`);
      await team.getByTestId("decline-button").click({ timeout: 60_000 });
      await team.getByTestId("decline-note").fill("Reopening with the model off");
      await team.getByTestId("decline-button").click();
      await expect(team.getByTestId("retry-refund")).toBeVisible();

      await outage(request, "down");
      await team.getByTestId("retry-refund").click();
      await expect(team.getByTestId("proposed-without-ai")).toContainText("The AI model wasn't available");
      await expect(team.getByTestId("approval-reasons")).toContainText("code built this proposal", { timeout: 60_000 });
      await team.scrollIntoViewIfNeeded();
      await page.screenshot({ path: "screenshots/refund-without-ai.png" });
      await team.getByTestId("approve-button").click();
      await expect(team.getByText("Refunded", { exact: true })).toBeVisible({ timeout: 60_000 });
      expect(await enrollmentOf(request, id)).toMatchObject({ status: "refunded", refund: { refundStatus: "COMPLETED" } });
    });
  });

  test.describe("when the agent writes past its limits", () => {
    const skew = (request: APIRequestContext, mode: "long-notes" | "bad-input" | null) => request.post("/api/dev/mock/agent-input", { data: { mode } });

    test.beforeEach(async ({ request }) => {
      test.skip((await mode(request)) !== "mock", "Mock mode is the only place to script the agent's input. Live runs are checked by noFailedToolStep in the flows above.");
    });
    test.afterEach(async ({ request }) => {
      if ((await mode(request)) === "mock") await skew(request, null);
    });

    test("an over-long summary is shortened, not failed: the person gets the agent's own proposal", async ({ page, request }) => {
      const id = await buy(page, request, "Len Long");
      await skew(request, "long-notes");
      await failTwice(page);
      await page.getByTestId("refund-waiting").getByRole("link").click();
      const team = page.getByTestId(`enrollment-${id}`);
      await expect(team.getByTestId("approval-reasons")).toBeVisible({ timeout: 90_000 });
      const held = await enrollmentOf(request, id);
      expect(held.refund?.proposedWithoutAi).toBeUndefined();
      expect(held.refund!.proposal!.teamSummary!.length).toBeGreaterThan(360);
      expect(held.refund!.proposal!.teamSummary!.length).toBeLessThanOrEqual(600);
      await expect(team.getByTestId("agent-summary")).toContainText(held.refund!.proposal!.teamSummary!);
      await noFailedToolStep(page, held.refund!.runId);
    });

    test("input nothing can fix fails one step in plain words, the raw error waits under Details, and the refund still reaches a person", async ({ page, request }) => {
      const id = await buy(page, request, "Ida Input");
      await skew(request, "bad-input");
      await failTwice(page);
      await page.getByTestId("refund-waiting").getByRole("link").click();
      const team = page.getByTestId(`enrollment-${id}`);
      await expect(team.getByTestId("proposed-without-ai")).toContainText("stopped without proposing", { timeout: 60_000 });
      const timelines = page.getByTestId("tool-call-timeline");
      const failed = timelines.filter({ visible: true }).first().locator('[data-testid="timeline-step"][data-kind="tool"][data-status="failed"]').last();
      await expect(failed.getByTestId("step-error-line")).toHaveText(INPUT_DIDNT_FIT);
      expect((await timelines.allTextContents()).join("\n")).not.toMatch(RAW_ERROR);
      await failed.scrollIntoViewIfNeeded();
      await failed.screenshot({ path: "screenshots/timeline-step-error.png" });
      await expect(failed.getByTestId("step-details")).toHaveCount(1);
      await failed.getByTestId("step-details").click();
      await expect(failed.getByTestId("step-raw-error")).toContainText("too_small");
      await failed.getByTestId("step-details").click();
      await team.getByTestId("approve-button").click();
      await expect(team.getByText("Refunded", { exact: true })).toBeVisible({ timeout: 60_000 });
    });
  });

  test("the learner page's three steps, Buy, Take the test, Pass or refund, mark where the learner is, at 1440 and 390", { tag: "@live" }, async ({ page, request }) => {
    const strip = page.getByTestId("progress-strip");
    const states = async () => Promise.all(["buy", "test", "result"].map((s) => strip.getByTestId(`progress-step-${s}`).getAttribute("data-state")));
    const id = await buy(page, request, "Stella Steps");
    // Just bought: Buy is done with what PayPal took, the test is where the learner is.
    expect(await states()).toEqual(["done", "current", "todo"]);
    await expect(strip.getByTestId("progress-detail-buy")).toHaveText(`$${PRICE} paid through PayPal`);
    await expect(strip.getByTestId("progress-step-test")).toHaveAttribute("aria-current", "step");
    // It sits at the top of the page, above the guarantee.
    expect((await strip.boundingBox())!.y).toBeLessThan((await page.getByTestId("receipt").boundingBox())!.y);
    for (const screen of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(screen);
      await page.goto(`/learn/${id}`);
      await expect(strip.getByTestId("progress-step-test")).toHaveAttribute("data-state", "current");
      // Three steps side by side, all inside the screen.
      for (const s of ["buy", "test", "result"]) {
        const box = (await strip.getByTestId(`progress-step-${s}`).boundingBox())!;
        expect(box.x + box.width, `${s} inside ${screen.width}`).toBeLessThanOrEqual(screen.width);
      }
      const { wide, room } = await page.evaluate(() => ({ wide: document.documentElement.scrollWidth, room: window.innerWidth }));
      expect(wide).toBe(room);
      await page.screenshot({ path: `screenshots/learner-progress-${screen.width}.png` });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    // The made-up sample learner: every step done, and no PayPal payment claimed.
    await page.goto("/learn/sample_pass");
    expect(await states()).toEqual(["done", "done", "done"]);
    await expect(strip.getByTestId("progress-detail-buy")).toHaveText("Enrolled");
    await expect(strip.getByTestId("progress-detail-result")).toContainText("Passed");
    if (LIVE_AI) return;
    // After two fails (mock grader): Pass or refund is where the learner is, waiting on a person.
    await page.goto(`/learn/${id}`);
    await failTwice(page);
    await expect(page.getByTestId("refund-waiting").or(page.getByTestId("refund-in-review"))).toBeVisible({ timeout: 60_000 });
    expect(await states()).toEqual(["done", "done", "current"]);
    await expect(strip.getByTestId("progress-detail-test")).toHaveText(/^Tries: \d+, then \d+$/);
    await expect(strip.getByTestId("progress-step-result")).toHaveAttribute("aria-current", "step");
  });

  test("a course a creator made here: one live course set up through /creator, linked from /creator and the home page", { tag: "@live" }, async ({ page, request }) => {
    await page.goto("/");
    const fromHome = page.getByTestId("landing-example-course");
    await expect(fromHome).toHaveText(/A course a creator made here/);
    // Said plainly who made it.
    await expect(page.getByTestId("landing-example-course-who")).toContainText("by the app’s team");
    const href = (await fromHome.getAttribute("href"))!;
    expect(href).toMatch(/^\/c\/cc_[0-9a-f]{12}$/);
    await page.goto("/creator");
    await expect(page.getByTestId("creator-example-course")).toHaveAttribute("href", href);
    await expect(page.getByTestId("creator-example-course-who")).toContainText("Made on this form");
    await page.getByTestId("creator-example-course").click();
    await page.waitForURL(new RegExp(`${href}$`));
    // Its link carries its own rubric's fingerprint: the course the creator flow published, at its own price.
    const id = href.split("/c/")[1];
    const course = (await (await request.get(`/api/creator/courses/${id}`)).json()) as { id: string; fingerprint: string; rubricText: string; priceCents: number; rubric: { title: string } };
    expect(course.id).toBe(id);
    expect(id).toBe(`cc_${createHash("sha256").update(course.rubricText).digest("hex").slice(0, 12)}`);
    expect(course.priceCents).toBe(1900);
    await expect(page.getByRole("heading", { name: course.rubric.title })).toBeVisible();
    await expect(page.getByTestId("creator-buy")).toContainText("$19.00");
  });

  test("every page fits a phone with no sideways scroll", async ({ page, request }) => {
    const id = await buy(page, request, "Phoebe Phone");
    await attempt(page, "fail1", 1);
    await page.setViewportSize({ width: 390, height: 844 });
    for (const path of ["/course", `/learn/${id}`, "/team", "/cohort"]) {
      await page.goto(path);
      await page.waitForLoadState("networkidle");
      const { wide, room } = await page.evaluate(() => ({ wide: document.documentElement.scrollWidth, room: window.innerWidth }));
      expect(`${path} ${wide}`).toBe(`${path} ${room}`);
      await page.screenshot({ path: `screenshots/phone${path.replace(/\/learn\/.*/, "/learn").replace("/", "-")}.png`, fullPage: true });
    }

    if (SPONSOR_UI) {
      // Studio's widgets sit inside the screen, with no side panel taking half of it.
      const numbers = page.locator(".ag-studio-value-widget");
      await expect(numbers).toHaveCount(4);
      for (const box of await numbers.evaluateAll((all) => all.map((one) => one.getBoundingClientRect().right))) expect(box).toBeLessThanOrEqual(390);
      await expect(page.getByRole("main").getByTestId("cohort-studio").getByText("Filters", { exact: true })).toHaveCount(0);
      await expect(page.getByTestId("studio-edit")).toHaveCount(0);
    }
  });
});

test.describe("real AI path with no budget left", () => {
  test.skip(!LIVE_AI || process.env.AI_DAILY_CAP_USD !== "0", "Needs E2E_AI_MODE=live and AI_DAILY_CAP_USD=0. It costs nothing, because the cap stops the call.");

  test("no AI budget: the learner reads why, keeps their answers and nothing counts", async ({ page, request }) => {
    const id = await buy(page, request, "Cap Zero");
    await page.getByTestId("sample-fail1").click();
    await submitAttempt(page);
    await expect(page.getByTestId("grading-unavailable")).toContainText("run out of AI grading credit");
    await expect(page.getByTestId("answer-q1")).not.toBeEmpty();
    expect((await enrollmentOf(request, id)).attempts).toHaveLength(0);
  });
});

test.describe("paid run", () => {
  test.skip(!LIVE_AI || process.env.AI_DAILY_CAP_USD === "0", "Needs E2E_AI_MODE=live, which spends real money.");

  test("real AI: two fails, the refund agent proposes, a person approves", async ({ page, request }) => {
    const id = await buy(page, request, "Real Agent");
    await failTwice(page);
    const team = await (async () => {
      await page.getByTestId("refund-waiting").getByRole("link").click();
      return page.getByTestId(`enrollment-${id}`);
    })();
    await expect(team.getByTestId("approval-reasons")).toBeVisible({ timeout: 90_000 });
    const held = await enrollmentOf(request, id);
    expect(held.status).toBe("refund_pending");
    expect(held.refund?.refundId).toBeUndefined();
    if ((await mode(request)) === "sandbox") expect((await readPayPalObjects(held.payment!.orderId, held.payment!.captureId!)).capture.status).toBe("COMPLETED");

    await team.getByTestId("approve-button").click();
    await expect(team.getByText("Refunded", { exact: true })).toBeVisible({ timeout: 90_000 });
    // The live agent's own proposal, with no failed step: an over-long note is shortened, never failed.
    expect(held.refund?.proposedWithoutAi).toBeUndefined();
    await noFailedToolStep(page, held.refund!.runId);
    const { attempts, refund, payment } = await enrollmentOf(request, id);
    await page.goto(`/learn/${id}`);
    await expect(page.getByTestId("grader-1")).toContainText("Graded by Claude Sonnet 5.5");
    await expect(page.getByTestId("attempt-1").locator("blockquote").first()).toBeVisible();
    const budget = (await (await request.get("/api/kit/status")).json()).ai.budget;
    console.log("Real AI:", JSON.stringify({ scores: attempts.map((a) => a.score), reasons: held.refund?.proposal?.reasons, refund: [refund?.refundId, refund?.refundStatus, refund?.refundedCents], gradingUsd: attempts.reduce((sum, a) => sum + a.costUsd, 0), spentUsd: budget.spentUsd }));
    expect(attempts.flatMap((a) => a.runs).every((r) => !r.mocked)).toBe(true);
    if ((await mode(request)) === "sandbox") {
      const paypal = await readPayPalObjects(payment!.orderId, payment!.captureId!, refund!.refundId);
      console.log("PayPal re-read:", JSON.stringify({ capture: [paypal.capture.id, paypal.capture.status], refund: [paypal.refund?.id, paypal.refund?.status, paypal.refund?.amount.value] }));
      expect(paypal.refund).toMatchObject({ status: "COMPLETED", amount: { value: PRICE } });
      expect(paypal.capture.status).toBe("REFUNDED");
    }
  });

  test("real AI: the second reader recommends on a contest, quoting the note and the answer word for word", async ({ page, request }) => {
    const id = await buy(page, request, "Real Reader");
    await attempt(page, "fail1", 1);
    const graded = (await enrollmentOf(request, id)).attempts[0];
    const line = graded.runs[graded.shownRun].items.find((item) => item.verdict !== "met")!.id;
    const answer = samples.fail1[line.replace(/[a-z]$/, "") as keyof typeof samples.fail1];
    const quoted = answer.split(/[.,]/)[0].trim();
    const note = `My answer says "${quoted}", so this line should count.`;
    await page.getByTestId("contest-line").locator("summary").click();
    await page.getByTestId("contest-item").selectOption(line);
    await page.getByTestId("contest-note").fill(note);
    await page.getByTestId("contest-send").click();
    await expect.poll(async () => (await enrollmentOf(request, id)).contest?.secondReader, { timeout: 90_000 }).toBeTruthy();
    const reading = (await enrollmentOf(request, id)).contest!.secondReader!;
    console.log("Real AI second reader:", JSON.stringify(reading));
    expect(reading.error).toBeUndefined();
    expect(reading.mocked).toBe(false);
    expect(reading.recommendation).toMatch(/^(uphold|stand)$/);
    expect(reading.reason!.length).toBeGreaterThan(10);
    if (reading.learnerQuote) expect(note).toContain(reading.learnerQuote);
    if (reading.answerQuote) expect(answer).toContain(reading.answerQuote);
    expect((await enrollmentOf(request, id)).attempts[0].score).toBe(graded.score);
  });

  test("real AI: one failing and one passing attempt", async ({ page, request }) => {
    const id = await buy(page, request, "Real Run");
    const failing = await attempt(page, "fail1", 1);
    await skipTheWait(page);
    const passing = await attempt(page, "pass", 2);
    const { attempts, status } = await enrollmentOf(request, id);
    const budget = (await (await request.get("/api/kit/status")).json()).ai.budget;
    console.log("Real AI:", JSON.stringify({
      attempts: attempts.map((a) => ({ score: a.score, outcome: a.outcome, grades: a.runs.map((r) => r.total), quoteChecked: a.runs.map((r) => r.totalQuoteChecked), mocked: a.runs.some((r) => r.mocked), model: a.runs[0].model, costUsd: a.costUsd })),
      spentUsd: budget.spentUsd,
    }));
    expect(attempts.flatMap((a) => a.runs).every((r) => !r.mocked)).toBe(true);
    expect(attempts[0].outcome).toBe("fail");
    expect(failing).toBeLessThan(66);
    expect(attempts[1].outcome).toBe("pass");
    expect(passing).toBeGreaterThan(73);
    expect(status).toBe("passed");
  });
});
