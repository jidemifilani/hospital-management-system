import { test, expect, type APIRequestContext } from "@playwright/test";
import { apiToken, API_BASE, uniqueSuffix } from "./helpers";

/**
 * Four things reported from actually using the app. Each was a different way
 * of failing quietly: a link to a page that did not exist, a form asking for a
 * database id, a result that could not leave the screen, and an error message
 * the screen threw away.
 */
/**
 * Everything these need is made here. They used to take whatever the database
 * held: on a fresh one — CI's — the lab report test skipped every time, so it
 * had never checked anything there, and the dispense test only ran because an
 * earlier file happened to leave a prescription pending.
 */
async function fixturePatient(request: APIRequestContext, headers: Record<string, string>) {
  const s = uniqueSuffix();
  const res = await request.post(`${API_BASE}/patients`, {
    headers,
    data: {
      firstName: "Fixture",
      lastName: `Reported${s}`,
      dateOfBirth: "1979-03-02",
      gender: "FEMALE",
      phone: `+23481${Date.now().toString().slice(-8)}`,
      emergencyContactName: "Kin",
      emergencyContactPhone: "+2348011112222",
      emergencyContactRelation: "Husband",
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).id as string;
}

test.describe("reported issues", () => {
  test.beforeAll(async ({ request }) => {
    // The table the first test edits must have a row in it.
    await fixturePatient(request, { Authorization: `Bearer ${await apiToken(request)}` });
  });

  test("a patient can be edited from the table", async ({ page }) => {
    await page.goto("/patients");

    const firstRow = page.getByRole("row").nth(1);
    await expect(firstRow).toBeVisible();
    const name = (await firstRow.getByRole("cell").first().innerText()).split("\n")[0]!.trim();

    // The Edit action linked to a page that was never built, so it 404'd.
    await firstRow.getByRole("button").last().click();
    await page.getByRole("menuitem", { name: /edit/i }).click();

    await expect(page.getByRole("heading", { name: /^Edit / })).toBeVisible();
    // The form starts from what is on record rather than empty.
    await expect(page.getByLabel("First Name")).not.toHaveValue("");
    await expect(page.getByRole("button", { name: /save changes/i })).toBeVisible();
  });

  test("checking a visitor in finds the patient by name, not by id", async ({ page, request }) => {
    const token = await apiToken(request);
    const patients = await (
      await request.get(`${API_BASE}/patients?limit=1`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
    const patient = patients.data[0];
    const s = uniqueSuffix();

    await page.goto("/visitors");
    await page.getByRole("button", { name: /check in/i }).first().click();

    const dialog = page.getByRole("dialog");
    await dialog.getByLabel(/first name/i).fill(`Vis${s}`);
    await dialog.getByLabel(/last name/i).fill(`Itor${s}`);

    // Submitting is impossible until a real patient is chosen, rather than
    // failing afterwards on a foreign key nobody could see.
    await expect(dialog.getByRole("button", { name: /^check in$/i })).toBeDisabled();

    await dialog.getByLabel(/patient being visited/i).fill(patient.mrn);
    await dialog.getByRole("button", { name: new RegExp(patient.mrn) }).click();
    await expect(dialog.getByText(/^Selected /)).toBeVisible();

    await dialog.getByRole("button", { name: /^check in$/i }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText(`Vis${s}`)).toBeVisible();
  });

  test("a verified lab result can be printed", async ({ page, request }) => {
    const headers = { Authorization: `Bearer ${await apiToken(request)}` };
    const patientId = await fixturePatient(request, headers);

    const order = await request.post(`${API_BASE}/lab/orders`, {
      headers,
      data: { patientId, tests: ["Full blood count"], sampleType: "BLOOD" },
    });
    expect(order.status(), await order.text()).toBe(201);
    const withResults = await order.json();

    for (const [method, path, data] of [
      ["patch", "collect", undefined],
      [
        "post",
        "results",
        { results: [{ testName: "Haemoglobin", result: "13.2", unit: "g/dL", normalRange: "12-16" }] },
      ],
      ["patch", "verify", undefined],
    ] as const) {
      const res = await request[method](`${API_BASE}/lab/orders/${withResults.id}/${path}`, {
        headers,
        data,
      });
      expect(res.ok(), `${path}: ${await res.text()}`).toBe(true);
    }

    await page.goto(`/print/lab/${withResults.id}`);

    // The report has to stand on its own on paper: who it is about, what was
    // measured, and against what reference.
    await expect(page.getByText("Laboratory Report")).toBeVisible();
    // The order number sits beside its label in the same paragraph, so it is
    // read from the rendered text rather than matched as a standalone node.
    await expect(page.locator("body")).toContainText(withResults.orderNumber);
    await expect(page.getByRole("columnheader", { name: "Reference" })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Result" })).toBeVisible();
  });

  test("a dispense that cannot be filled says why", async ({ page, request }) => {
    const headers = { Authorization: `Bearer ${await apiToken(request)}` };
    const patientId = await fixturePatient(request, headers);
    const s = uniqueSuffix();

    // A drug the pharmacy has none of, so the dispense has to fail, and say so.
    const drug = await request.post(`${API_BASE}/pharmacy/drugs`, {
      headers,
      data: { name: `Unstocked ${s}`, code: `UNS${s}`, category: "DRUG", unit: "tab", sellingPrice: 50 },
    });
    expect(drug.status(), await drug.text()).toBe(201);

    const created = await request.post(`${API_BASE}/pharmacy/prescriptions`, {
      headers,
      data: {
        patientId,
        acknowledgeWarnings: true,
        items: [
          {
            drugItemId: (await drug.json()).id,
            dosage: "1 tab",
            frequency: "twice daily",
            duration: "5 days",
            quantity: 10,
          },
        ],
      },
    });
    expect(created.status(), await created.text()).toBe(201);
    const pending = await created.json();

    await page.goto("/pharmacy");
    const row = page.getByRole("row").filter({ hasText: pending.prescriptionNo });
    await expect(row).toBeVisible();
    await row.click();

    await page.getByRole("button", { name: /dispense/i }).first().click();

    // Previously this said only "Failed to dispense", which told a pharmacist
    // nothing about which drug was short or by how much.
    await expect(page.getByText(/insufficient stock|out of stock|need \d+/i)).toBeVisible();
  });
});
