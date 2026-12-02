import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { ADMIN, API_BASE, assertDistinctFieldNames, login, uniqueSuffix, waitForApi } from "./helpers";

/**
 * Two hospitals in one system.
 *
 * Everything here signs in for itself. Switching branch ends the session that
 * was switched from, and the other specs share one saved session.
 */
test.use({ storageState: { cookies: [], origins: [] } });
test.describe.configure({ mode: "serial" });

const tag = uniqueSuffix();
const MAIN = "CareSync General Hospital";
const ANNEX = `Annex ${tag}`;
const FINANCE = { email: `finance${tag}@example.test`, password: "Finance@12345" };

const as = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } });

async function signIn(request: APIRequestContext, who: { email: string; password: string }) {
  await waitForApi(request);
  const res = await request.post(`${API_BASE}/auth/login`, { data: who });
  expect(res.ok(), await res.text()).toBe(true);
  return (await res.json()) as {
    accessToken: string;
    refreshToken: string;
    user: { id: string; organizationId: string };
  };
}

async function inBranch(request: APIRequestContext, who: typeof FINANCE, organizationId: string) {
  const { accessToken } = await signIn(request, who);
  const res = await request.post(`${API_BASE}/auth/switch-branch`, {
    ...as(accessToken),
    data: { organizationId },
  });
  expect(res.ok(), await res.text()).toBe(true);
  return (await res.json()).accessToken as string;
}

const branchId = async (request: APIRequestContext, name: string) => {
  const { accessToken } = await signIn(request, ADMIN);
  const branches = await (await request.get(`${API_BASE}/group/branches`, as(accessToken))).json();
  return branches.find((b: { name: string }) => b.name === name).id as string;
};

const switchTo = async (page: Page, from: string, to: string) => {
  await page.getByRole("button", { name: `Branch: ${from}. Switch branch` }).click();
  await page.getByRole("menuitem", { name: new RegExp(to) }).click();
  await expect(page.getByRole("button", { name: `Branch: ${to}. Switch branch` })).toBeVisible({
    timeout: 60_000,
  });
};

test("setting up a group and opening a branch", async ({ page }) => {
  await login(page);
  await page.goto("/group");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

  const setUp = page.getByRole("button", { name: "Set up the group" });
  const overview = page.getByRole("tab", { name: "Overview" });
  await expect(setUp.or(overview)).toBeVisible();
  if (await setUp.isVisible()) {
    await page.getByLabel("Name of the group").fill("CareSync Group");
    await setUp.click();
  }
  await expect(overview).toBeVisible();

  await page.getByRole("tab", { name: "Branches", exact: true }).click();
  await page.getByRole("button", { name: "Open a branch" }).click();
  const dialog = page.getByRole("dialog");
  await assertDistinctFieldNames(dialog, "open a branch");
  await dialog.getByLabel("Branch name").fill(ANNEX);
  await dialog.getByRole("button", { name: "Open it" }).click();

  // The switcher appears once there is somewhere to go.
  await expect(page.getByRole("button", { name: `Branch: ${MAIN}. Switch branch` })).toBeVisible({
    timeout: 60_000,
  });
});

test("moving to the other branch shows its records and none of the first's", async ({ page, request }) => {
  const { accessToken } = await signIn(request, ADMIN);
  const patient = await request.post(`${API_BASE}/patients`, {
    ...as(accessToken),
    data: {
      firstName: "Onlymain", lastName: `Probe${tag}`, dateOfBirth: "1990-04-05", gender: "FEMALE",
      phone: `+234801${tag}`, emergencyContactName: "Kin", emergencyContactPhone: "+2348011112222",
      emergencyContactRelation: "Sister",
    },
  });
  expect(patient.status(), await patient.text()).toBe(201);
  const { id } = await patient.json();

  await login(page);
  await page.goto(`/patients/${id}`);
  await expect(page.getByText(`Probe${tag}`).first()).toBeVisible();

  await switchTo(page, MAIN, ANNEX);
  await expect(page).toHaveURL(/\/dashboard/);

  await page.goto("/patients");
  await expect(page.getByText(/no patients/i).first()).toBeVisible();

  const annexToken = await page.evaluate(async () => {
    const s = await (await fetch("/api/auth/session")).json();
    return s.user.accessToken as string;
  });
  expect((await request.get(`${API_BASE}/patients/${id}`, as(annexToken))).status()).toBe(404);

  await switchTo(page, ANNEX, MAIN);
  await page.goto(`/patients/${id}`);
  await expect(page.getByText(`Probe${tag}`).first()).toBeVisible();
});

test("a tab left open on the old branch cannot save into the new one", async ({ page, context }) => {
  await login(page);
  await page.goto("/patients/new");
  const shown = await page.evaluate(async () => {
    const s = await (await fetch("/api/auth/session")).json();
    return s.user.organizationId as string;
  });

  const other = await context.newPage();
  await other.goto("/dashboard");
  await switchTo(other, MAIN, ANNEX);

  // Said on screen…
  await page.bringToFront();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.getByRole("alertdialog")).toContainText("You switched branch in another tab");
  await expect(page.getByRole("alertdialog")).toContainText(ANNEX);

  // …and refused by the API, for a request already on its way.
  const refused = await page.evaluate(async ([api, branch]) => {
    const s = await (await fetch("/api/auth/session")).json();
    const res = await fetch(`${api}/patients?limit=1`, {
      headers: { Authorization: `Bearer ${s.user.accessToken}`, "X-Branch": branch! },
    });
    return { status: res.status, body: await res.json() };
  }, [API_BASE, shown]);
  expect(refused.status).toBe(409);
  expect(refused.body.error).toBe("BranchChanged");
});

test("a second person is given the branch and the group's figures", async ({ page, request }) => {
  const { accessToken } = await signIn(request, ADMIN);
  const made = await request.post(`${API_BASE}/users`, {
    ...as(accessToken),
    data: {
      ...FINANCE, role: "HOSPITAL_ADMIN", firstName: "Funke", lastName: `Ade${tag}`,
      phone: "+2348000000001",
    },
  });
  expect(made.status(), await made.text()).toBe(201);

  await login(page);
  await page.goto("/group");
  await page.getByRole("tab", { name: "Branches", exact: true }).click();
  await page.getByRole("button", { name: `People in ${ANNEX}` }).click();

  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Their email").fill("nobody@example.test");
  await dialog.getByLabel("Role here").click();
  await page.getByRole("option", { name: "Hospital admin" }).click();
  await dialog.getByRole("button", { name: "Add them" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Nobody in this group has an active account");

  await dialog.getByLabel("Their email").fill(FINANCE.email);
  await dialog.getByRole("button", { name: "Add them" }).click();
  await expect(dialog.getByRole("list", { name: `People in ${ANNEX}` })).toContainText(FINANCE.email);
  await page.keyboard.press("Escape");

  // Before being admitted to the group, an administrator sees none of it.
  const before = await signIn(request, FINANCE);
  expect((await request.get(`${API_BASE}/group/overview`, as(before.accessToken))).status()).toBe(403);

  await page.getByRole("tab", { name: "Access" }).click();
  await page.getByLabel("Their email").fill(FINANCE.email);
  await page.getByRole("button", { name: "Give access" }).click();
  await expect(page.getByRole("list", { name: "Who has access" })).toContainText(FINANCE.email);

  expect((await request.get(`${API_BASE}/group/overview`, as(before.accessToken))).status()).toBe(200);
  // Finance, not administration.
  expect((await request.get(`${API_BASE}/group/members`, as(before.accessToken))).status()).toBe(403);
});

test("a charge between branches is answered by somebody else, and posts to both or neither", async ({
  page,
  request,
}) => {
  const annexId = await branchId(request, ANNEX);
  const main = await signIn(request, ADMIN);
  const adminInAnnex = await inBranch(request, ADMIN, annexId);
  const financeInAnnex = await inBranch(request, FINANCE, annexId);

  await login(page);
  await page.goto("/group");
  await page.getByRole("tab", { name: "Between branches" }).click();
  await page.getByRole("button", { name: "Record a dealing" }).click();
  const dialog = page.getByRole("dialog");
  await assertDistinctFieldNames(dialog, "record a dealing");
  await dialog.getByLabel("Other branch").click();
  await page.getByRole("option", { name: ANNEX }).click();
  await dialog.getByLabel(/^Amount/).fill("25000.50");
  await dialog.getByLabel("What it was for").fill(`Histology ${tag}`);
  await dialog.getByRole("button", { name: "Record it" }).click();

  const row = page.getByRole("listitem").filter({ hasText: `Histology ${tag}` });
  await expect(row).toContainText("Waiting for an answer");
  await expect(row.getByRole("button", { name: "Accept" })).toBeHidden();

  const find = async (token: string) =>
    (await (await request.get(`${API_BASE}/group/intercompany`, as(token))).json()).find(
      (t: { description: string }) => t.description === `Histology ${tag}`,
    );
  const { id } = await find(main.accessToken);
  const decide = (token: string, decision: string) =>
    request.post(`${API_BASE}/group/intercompany/${id}/decision`, { ...as(token), data: { decision } });
  const trial = async (token: string) =>
    (await (await request.get(`${API_BASE}/accounting/trial-balance`, as(token))).json()).rows as {
      code: string;
      balance: string;
    }[];
  const balanceOf = async (token: string, code: string) =>
    Number((await trial(token)).find((r) => r.code === code)?.balance ?? 0);

  const before = {
    due: await balanceOf(main.accessToken, "1240"),
    earned: await balanceOf(main.accessToken, "4080"),
  };

  // The sender cannot answer their own, from either branch.
  expect((await decide(main.accessToken, "ACCEPT")).status()).toBe(403);
  expect((await decide(adminInAnnex, "ACCEPT")).status()).toBe(403);
  // Nor can the right person from the wrong branch.
  expect((await decide((await signIn(request, FINANCE)).accessToken, "ACCEPT")).status()).toBe(403);
  expect(await balanceOf(main.accessToken, "1240")).toBe(before.due);

  const accepted = await decide(financeInAnnex, "ACCEPT");
  expect(accepted.status(), await accepted.text()).toBe(201);
  expect((await decide(financeInAnnex, "ACCEPT")).status()).toBe(400);

  expect((await balanceOf(main.accessToken, "1240")) - before.due).toBeCloseTo(25000.5, 2);
  expect((await balanceOf(main.accessToken, "4080")) - before.earned).toBeCloseTo(25000.5, 2);
  expect(await balanceOf(financeInAnnex, "2020")).toBeCloseTo(25000.5, 2);
  expect(await balanceOf(financeInAnnex, "5030")).toBeCloseTo(25000.5, 2);
});

test("the group's statements take out what the branches charged each other", async ({ page, request }) => {
  const { accessToken } = await signIn(request, ADMIN);

  const pl = await (await request.get(`${API_BASE}/group/consolidation/profit-and-loss`, as(accessToken))).json();
  const charged = pl.income.find((r: { code: string }) => r.code === "4080");
  expect(Number(charged.total)).toBeGreaterThan(0);
  expect(Number(charged.consolidated)).toBe(0);
  expect(Number(pl.expense.find((r: { code: string }) => r.code === "5030").consolidated)).toBe(0);
  expect(pl.checks.eliminationsBalance).toBe(true);

  const bs = await (await request.get(`${API_BASE}/group/consolidation/balance-sheet`, as(accessToken))).json();
  expect(bs.checks).toMatchObject({ balanced: true, eliminationsBalance: true });
  expect(Number(bs.assets.find((r: { code: string }) => r.code === "1240").consolidated)).toBe(0);

  await login(page);
  await page.goto("/group");
  await page.getByRole("tab", { name: "Statements" }).click();
  const table = page.getByRole("table");
  await expect(table.getByRole("columnheader", { name: "Between branches" })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: ANNEX })).toBeVisible();
  const internal = table.getByRole("row", { name: /Charges to Group Branches/ });
  await expect(internal.getByRole("cell").last()).toHaveText("0.00");
});

test("the two halves cannot be pulled apart", async ({ request }) => {
  const annexId = await branchId(request, ANNEX);
  const { accessToken } = await signIn(request, ADMIN);
  const finance = await inBranch(request, FINANCE, annexId);

  const accounts = await (await request.get(`${API_BASE}/accounting/accounts`, as(accessToken))).json();
  const due = accounts.find((a: { code: string }) => a.code === "1240");
  const ledger = await (
    await request.get(`${API_BASE}/accounting/ledger/${due.id}`, as(accessToken))
  ).json();
  const entry = ledger.entries[ledger.entries.length - 1];

  // Not by reversing one side of it…
  const reversal = await request.post(`${API_BASE}/accounting/entries/${entry.entryId}/reverse`, as(accessToken));
  expect(reversal.status()).toBe(400);
  expect((await reversal.json()).message).toContain("counterpart in another branch");

  // …nor by posting to one side by hand.
  const manual = await request.post(`${API_BASE}/accounting/entries`, {
    ...as(accessToken),
    data: {
      description: "by hand",
      lines: [{ accountCode: "1240", debit: 10 }, { accountCode: "1010", credit: 10 }],
    },
  });
  expect(manual.status()).toBe(400);
  expect((await manual.json()).message).toContain("intercompany ledger");

  // Paying more than is owed would be a loan nobody agreed to.
  const tooMuch = await request.post(`${API_BASE}/group/intercompany`, {
    ...as(finance),
    data: { kind: "SETTLEMENT", toOrganizationId: await branchId(request, MAIN), amount: 9_999_999, description: "x" },
  });
  expect(tooMuch.status()).toBe(400);
  expect((await tooMuch.json()).message).toContain("is owed");
});

test("reversing undoes it in both branches", async ({ request }) => {
  const annexId = await branchId(request, ANNEX);
  const finance = await inBranch(request, FINANCE, annexId);
  const list = await (await request.get(`${API_BASE}/group/intercompany`, as(finance))).json();
  const { id } = list.find((t: { description: string }) => t.description === `Histology ${tag}`);

  const done = await request.post(`${API_BASE}/group/intercompany/${id}/reverse`, {
    ...as(finance),
    data: { reason: "Billed in error" },
  });
  expect(done.status(), await done.text()).toBe(201);

  const balances = await (await request.get(`${API_BASE}/group/intercompany/balances`, as(finance))).json();
  expect(balances.filter((b: { debtorId: string }) => b.debtorId === annexId)).toEqual([]);

  const bs = await (await request.get(`${API_BASE}/group/consolidation/balance-sheet`, as(finance))).json();
  expect(bs.checks).toMatchObject({ balanced: true, eliminationsBalance: true });
});

test("somebody can change their own password, and their other sessions end", async ({ page, request }) => {
  const elsewhere = await signIn(request, FINANCE);
  await login(page, FINANCE);

  const openDialog = async () => {
    await page.getByRole("button", { name: /Funke/ }).click();
    await page.getByRole("menuitem", { name: "Change password" }).click();
  };
  await openDialog();
  const dialog = page.getByRole("dialog");
  // Loaded when first asked for, so it is not there the instant the menu closes.
  await expect(dialog.getByLabel("Current password")).toBeVisible();
  await assertDistinctFieldNames(dialog, "change password");

  await dialog.getByLabel("Current password").fill("not it");
  await dialog.getByLabel("Choose a new one").fill("Changed@12345");
  await dialog.getByLabel("Type it again").fill("Changed@12345");
  await dialog.getByRole("button", { name: "Change password" }).click();
  await expect(dialog.getByRole("alert")).toContainText("current password is not right");

  await dialog.getByLabel("Current password").fill(FINANCE.password);
  await dialog.getByRole("button", { name: "Change password" }).click();
  await expect(dialog).toBeHidden();

  const refresh = (refreshToken: string) =>
    request.post(`${API_BASE}/auth/refresh`, { data: { refreshToken } });
  expect((await refresh(elsewhere.refreshToken)).status()).toBe(401);
  expect((await request.post(`${API_BASE}/auth/login`, { data: FINANCE })).status()).toBe(401);

  // This one carries on.
  await page.reload();
  await expect(page.getByRole("button", { name: /Funke/ })).toBeVisible();
  await signIn(request, { ...FINANCE, password: "Changed@12345" });
});

test("an administrator can put a forgotten password right", async ({ page, request }) => {
  await login(page);
  await page.goto("/admin/users");
  await page.getByPlaceholder(/search by name/i).fill(FINANCE.email);
  await page.getByRole("button", { name: `Actions for ${FINANCE.email}` }).click();
  await page.getByRole("menuitem", { name: "Reset Password" }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Reset password" })).toBeDisabled();
  await dialog.getByLabel("Temporary password").fill("Temporary@123");
  await dialog.getByRole("button", { name: "Reset password" }).click();
  await expect(dialog).toBeHidden();

  await signIn(request, { ...FINANCE, password: "Temporary@123" });
});

test("closing a branch shuts people out of it, and reopening lets them back", async ({ request }) => {
  const annexId = await branchId(request, ANNEX);
  const { accessToken } = await signIn(request, ADMIN);
  const inside = await inBranch(request, { ...FINANCE, password: "Temporary@123" }, annexId);
  const set = (isActive: boolean) =>
    request.patch(`${API_BASE}/group/branches/${annexId}`, { ...as(accessToken), data: { isActive } });

  expect((await request.get(`${API_BASE}/patients?limit=1`, as(inside))).status()).toBe(200);
  expect((await set(false)).ok()).toBe(true);
  expect((await request.get(`${API_BASE}/patients?limit=1`, as(inside))).status()).toBe(401);
  expect((await set(true)).ok()).toBe(true);
  expect((await request.get(`${API_BASE}/patients?limit=1`, as(inside))).status()).toBe(200);
});

test("nobody can close the branch they are standing in", async ({ request }) => {
  const { accessToken, user } = await signIn(request, ADMIN);
  const res = await request.patch(`${API_BASE}/group/branches/${user.organizationId}`, {
    ...as(accessToken),
    data: { isActive: false },
  });
  expect(res.status()).toBe(400);
});
