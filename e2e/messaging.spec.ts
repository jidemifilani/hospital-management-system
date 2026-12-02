import { test, expect, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { API_BASE, apiToken, assertDistinctFieldNames, DOCTOR, login, STORAGE_STATE, uniqueSuffix } from "./helpers";

/**
 * Messaging is only worth having if what one person sends reaches the other,
 * and only those two. These run two real people at once.
 */

const ADMIN_NAME = "System Administrator";
const DOCTOR_NAME = "Chidi Adeyemi";

async function tokenFor(request: APIRequestContext, who: { email: string; password: string }) {
  const res = await request.post(`${API_BASE}/auth/login`, { data: who });
  expect(res.ok()).toBe(true);
  return (await res.json()).accessToken as string;
}

const as = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });

async function doctorStaffId(request: APIRequestContext, token: string) {
  const res = await request.get(`${API_BASE}/messages/directory?search=Adeyemi`, as(token));
  return (await res.json())[0].id as string;
}

/** A group conversation with the doctor, so each test has one of its own. */
async function groupWithDoctor(request: APIRequestContext, title: string) {
  const token = await apiToken(request);
  const res = await request.post(`${API_BASE}/messages/conversations`, {
    ...as(token),
    data: { kind: "GROUP", title, memberIds: [await doctorStaffId(request, token)] },
  });
  expect(res.status()).toBe(201);
  return { token, id: (await res.json()).id as string };
}

async function asDoctor(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  await login(page, DOCTOR);
  return page;
}

const compose = async (page: Page, text: string) => {
  await page.getByLabel("Message", { exact: true }).fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
};

test.describe("messages", () => {
  test("writing to a colleague reaches them, without either reloading", async ({ page, browser }) => {
    const s = uniqueSuffix();
    const doctor = await asDoctor(browser);

    await page.goto("/messages");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Messages");

    await page.getByRole("button", { name: "New message" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Who to").fill("Adeyemi");
    await dialog.getByRole("button", { name: new RegExp(DOCTOR_NAME) }).click();
    await dialog.getByRole("button", { name: "Start" }).click();
    await expect(page.getByRole("heading", { level: 2, name: DOCTOR_NAME })).toBeVisible();

    await doctor.goto(page.url());
    await expect(doctor.getByRole("heading", { level: 2, name: ADMIN_NAME })).toBeVisible();

    await compose(page, `Please see bed 4 ${s}`);
    const log = page.getByRole("log");
    await expect(log.getByText(`Please see bed 4 ${s}`)).toBeVisible();
    await expect(log.getByText("Sending…")).toBeHidden();

    // Well inside the half minute the screen would wait if nothing told it.
    await expect(doctor.getByRole("log").getByText(`Please see bed 4 ${s}`)).toBeVisible({
      timeout: 10_000,
    });

    await compose(doctor, `On my way ${s}`);
    await expect(log.getByText(`On my way ${s}`)).toBeVisible({ timeout: 10_000 });

    await doctor.context().close();
  });

  test("an unread message shows in the header of any screen, in words, until it is read", async ({
    browser,
    request,
  }) => {
    const { token, id } = await groupWithDoctor(request, `Handover ${uniqueSuffix()}`);
    const doctor = await asDoctor(browser);
    await doctor.goto("/patients");
    const link = doctor.getByRole("link", { name: /^Messages\./ });

    await request.post(`${API_BASE}/messages/conversations/${id}/messages`, {
      ...as(token),
      data: { content: "Bloods are back", clientId: crypto.randomUUID() },
    });
    await expect(link).toHaveAccessibleName(/\d+ unread message/);

    await doctor.goto(`/messages?c=${id}`);
    await expect(doctor.getByRole("log").getByText("Bloods are back")).toBeVisible();

    await expect
      .poll(async () => {
        const list = await (
          await request.get(`${API_BASE}/messages/conversations`, as(await tokenFor(request, DOCTOR)))
        ).json();
        return list.find((c: { id: string }) => c.id === id).unread;
      })
      .toBe(0);

    await doctor.context().close();
  });

  test("an urgent message asks to be confirmed, and says who has", async ({ page, browser, request }) => {
    const s = uniqueSuffix();
    const { id } = await groupWithDoctor(request, `Ward 3 ${s}`);

    await page.goto(`/messages?c=${id}`);
    await page.getByLabel("Urgent").click();
    await expect(page.getByText("Everyone will be asked to confirm they have seen it.")).toBeVisible();
    await page.getByLabel("Message", { exact: true }).fill(`BP 70/40 bed 2 ${s}`);
    await page.getByRole("button", { name: "Send as urgent" }).click();
    await expect(page.getByRole("log").getByText(`Not seen yet. Waiting for ${DOCTOR_NAME}`)).toBeVisible();

    const doctor = await asDoctor(browser);
    await expect(doctor.getByRole("link", { name: /urgent message.* waiting for you/ })).toBeVisible();
    await doctor.goto(`/messages?c=${id}`);
    await doctor.getByRole("button", { name: "I have seen this" }).click();
    await expect(doctor.getByRole("button", { name: "I have seen this" })).toBeHidden();

    await expect(page.getByRole("log").getByText("Seen by everyone")).toBeVisible({ timeout: 10_000 });
    await doctor.context().close();
  });

  test("a message taken back is gone for everybody", async ({ page, browser, request }) => {
    const s = uniqueSuffix();
    const { id } = await groupWithDoctor(request, `Corrections ${s}`);
    const doctor = await asDoctor(browser);
    await doctor.goto(`/messages?c=${id}`);

    await page.goto(`/messages?c=${id}`);
    await compose(page, `Wrong patient ${s}`);
    await expect(doctor.getByRole("log").getByText(`Wrong patient ${s}`)).toBeVisible({ timeout: 10_000 });

    await page.getByRole("button", { name: "Take back" }).click();
    await expect(page.getByRole("log").getByText("You took this message back")).toBeVisible();
    await expect(doctor.getByRole("log").getByText("This message was taken back")).toBeVisible({ timeout: 10_000 });
    await expect(doctor.getByText(`Wrong patient ${s}`)).toBeHidden();

    await doctor.context().close();
  });

  /**
   * The cruellest case: the message arrived, and the answer was lost on the
   * way back. The screen says it was not sent; it was.
   */
  async function loseTheAnswer(page: Page, request: APIRequestContext, title: string) {
    const { token, id } = await groupWithDoctor(request, title);
    let lost = false;
    await page.route(`**/messages/conversations/${id}/messages`, async (route) => {
      if (route.request().method() !== "POST" || lost) return route.fallback();
      lost = true;
      await route.fetch();
      await route.abort("connectionreset");
    });
    await page.goto(`/messages?c=${id}`);
    await expect(page.getByRole("log").getByText("Nothing said yet. Write the first message below.")).toBeVisible();

    const stored = async () =>
      (await (await request.get(`${API_BASE}/messages/conversations/${id}/messages`, as(token))).json())
        .messages.length;
    return { stored };
  }

  test("a message whose answer was lost puts itself right, and is there once", async ({ page, request }) => {
    const s = uniqueSuffix();
    const { stored } = await loseTheAnswer(page, request, `Patchy wifi ${s}`);

    await compose(page, `Dextrose given ${s}`);
    await expect(page.getByRole("log").getByText(/^Not sent\./)).toBeVisible();

    // The server says a message arrived; the screen fetches it and sees that
    // this is the one it thought had failed.
    await expect(page.getByRole("log").getByText(/^Not sent\./)).toBeHidden({ timeout: 10_000 });
    await expect(page.getByRole("log").getByText(`Dextrose given ${s}`)).toHaveCount(1);
    expect(await stored()).toBe(1);
  });

  test("trying again sends it once, even though it had arrived", async ({ page, request }) => {
    // Nothing from the server this time, so the screen cannot find out by
    // itself and the person presses Try again.
    await page.routeWebSocket(/\/api\/v1\/realtime/, () => {});

    const s = uniqueSuffix();
    const { stored } = await loseTheAnswer(page, request, `No signal ${s}`);

    await compose(page, `Dextrose given ${s}`);
    await expect(page.getByRole("log").getByText(/^Not sent\./)).toBeVisible();
    await page.getByRole("button", { name: "Try again" }).click();

    await expect(page.getByRole("log").getByText(/^Not sent\./)).toBeHidden();
    await expect(page.getByRole("log").getByText(`Dextrose given ${s}`)).toHaveCount(1);
    expect(await stored()).toBe(1);
  });

  test("a conversation cannot be read by somebody who is not in it", async ({ browser, request }) => {
    const token = await apiToken(request);
    const doctorId = await doctorStaffId(request, token);
    const doctorToken = await tokenFor(request, DOCTOR);

    const { id } = await groupWithDoctor(request, `Private ${uniqueSuffix()}`);
    await request.post(`${API_BASE}/messages/conversations/${id}/messages`, {
      ...as(token),
      data: { content: "Not for the doctor any more", clientId: crypto.randomUUID() },
    });
    expect((await request.get(`${API_BASE}/messages/conversations/${id}`, as(doctorToken))).status()).toBe(200);

    await request.delete(`${API_BASE}/messages/conversations/${id}/members/${doctorId}`, as(token));
    for (const path of ["", "/messages"]) {
      const res = await request.get(`${API_BASE}/messages/conversations/${id}${path}`, as(doctorToken));
      expect(res.status()).toBe(404);
    }

    const doctor = await asDoctor(browser);
    await doctor.goto(`/messages?c=${id}`);
    await expect(doctor.getByText("Conversation not found")).toBeVisible();
    await expect(doctor.getByText("Not for the doctor any more")).toBeHidden();
    await doctor.context().close();
  });

  test("what is said is not left readable in the audit trail", async ({ request }) => {
    const { token, id } = await groupWithDoctor(request, `Audit ${uniqueSuffix()}`);
    const secret = `seropositive-${uniqueSuffix()}`;
    await request.post(`${API_BASE}/messages/conversations/${id}/messages`, {
      ...as(token),
      data: { content: secret, clientId: crypto.randomUUID() },
    });

    await expect
      .poll(async () => {
        const audit = await request.get(`${API_BASE}/audit?limit=20`, as(token));
        const text = await audit.text();
        return { recorded: text.includes("messages/conversations/messages"), leaked: text.includes(secret) };
      })
      .toEqual({ recorded: true, leaked: false });
  });

  test("the form's fields can be told apart", async ({ page }) => {
    await page.goto("/messages");
    await page.getByRole("button", { name: "New message" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("tab", { name: "A group" }).click();
    await expect(dialog.getByLabel("What it is about")).toBeVisible();
    await assertDistinctFieldNames(dialog, "new conversation");
  });
});

test.describe("messages on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, storageState: STORAGE_STATE });

  test("shows one thing at a time, and nothing off the side", async ({ page, request }) => {
    const title = `Phone ${uniqueSuffix()}`;
    await groupWithDoctor(request, title);
    await page.goto("/messages");

    await page.getByRole("button", { name: new RegExp(title) }).click();
    await expect(page.getByRole("heading", { level: 2, name: title })).toBeVisible();
    await expect(page.getByLabel("Find a conversation")).toBeHidden();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);

    for (const control of await page.locator("main").getByRole("button").all()) {
      if (!(await control.isVisible())) continue;
      const box = await control.boundingBox();
      expect(box!.height, await control.innerText()).toBeGreaterThanOrEqual(36);
    }

    await page.getByRole("button", { name: "Back to messages" }).click();
    await expect(page.getByLabel("Find a conversation")).toBeVisible();
  });
});
