import { expect, test, type Page } from '@playwright/test';

// ---------------------------------------------------------------------------
// Minimal Pure-TS OOXML (.xlsx) Multi-Worksheet Fixture Builder (Stored ZIP)
// Zero extra dependencies required.
// ---------------------------------------------------------------------------

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildMultiSheetXlsxBuffer(): Buffer {
  const entries: Array<{ name: string; content: string }> = [
    {
      name: '[Content_Types].xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`,
    },
    {
      name: '_rels/.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    },
    {
      name: 'xl/workbook.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Overview" sheetId="1" r:id="rId1"/>
    <sheet name="RegionalSales" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`,
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>SummaryKey</t></is></c>
      <c r="B1" t="inlineStr"><is><t>Note</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>Quarter</t></is></c>
      <c r="B2" t="inlineStr"><is><t>Q4</t></is></c>
    </row>
  </sheetData>
</worksheet>`,
    },
    {
      name: 'xl/worksheets/sheet2.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Region</t></is></c>
      <c r="B1" t="inlineStr"><is><t>Revenue</t></is></c>
      <c r="C1" t="inlineStr"><is><t>Manager Email</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>North</t></is></c>
      <c r="B2"><v>4200</v></c>
      <c r="C2" t="inlineStr"><is><t>north@example.com</t></is></c>
    </row>
    <row r="3">
      <c r="A3" t="inlineStr"><is><t>South</t></is></c>
      <c r="B3"><v>5800</v></c>
      <c r="C3" t="inlineStr"><is><t>south@example.com</t></is></c>
    </row>
  </sheetData>
</worksheet>`,
    },
  ];

  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const dataBytes = enc.encode(e.content);
    const sum = crc32(dataBytes);

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, sum, true);
    lv.setUint32(18, dataBytes.byteLength, true);
    lv.setUint32(22, dataBytes.byteLength, true);
    lv.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);
    localParts.push(lfh, dataBytes);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, dataBytes.byteLength, true);
    cv.setUint32(24, dataBytes.byteLength, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);
    cdParts.push(cdh);

    offset += lfh.byteLength + dataBytes.byteLength;
  }

  const cdOffset = offset;
  const cdSize = cdParts.reduce((s, p) => s + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);

  const merged = new Uint8Array(offset + cdSize + eocd.byteLength);
  let pos = 0;
  for (const p of [...localParts, ...cdParts, eocd]) {
    merged.set(p, pos);
    pos += p.byteLength;
  }
  return Buffer.from(merged);
}

async function waitForAppReady(page: Page) {
  await page.goto('/');
  await expect(page.locator('[data-testid="nav-datasets-button"]').first()).toBeVisible();
  await expect(
    page.locator('[data-testid="sidebar-active-dataset-name"]').first()
  ).toContainText('E-Commerce Demo');
}

async function openDatasetsPanel(page: Page) {
  await page.locator('[data-testid="nav-datasets-button"]').first().click();
  await expect(page.getByRole('region', { name: 'Dataset Management' })).toBeVisible();
}

test.describe('Gate 3 Real-Browser Chromium E2E', () => {
  test('CSV import cancel/confirm, Step 7 PII blocking, reload persistence, switch, and delete', async ({
    page,
  }) => {
    await waitForAppReady(page);
    await openDatasetsPanel(page);

    // 1. Open import, choose CSV, cancel -> confirm no dataset added
    const csvBuffer = Buffer.from(
      'Employee,Email,Salary,Department\nAlice,alice@example.com,95000,Engineering\nBob,bob@example.com,82000,Operations\n',
      'utf8'
    );
    await page.getByTestId('open-dataset-import-button').click();
    await page.getByTestId('dataset-file-input').setInputFiles({
      name: 'staff_roster.csv',
      mimeType: 'text/csv',
      buffer: csvBuffer,
    });
    await expect(page.getByTestId('sensitive-toggle-email')).toBeChecked();
    await expect(page.getByTestId('sensitive-toggle-salary')).toBeChecked();
    await page.getByTestId('import-cancel-button').click();
    await expect(page.getByRole('heading', { name: 'Datasets (1)' })).toBeVisible();

    // 2. Import and confirm
    await page.getByTestId('open-dataset-import-button').click();
    await page.getByTestId('dataset-file-input').setInputFiles({
      name: 'staff_roster.csv',
      mimeType: 'text/csv',
      buffer: csvBuffer,
    });
    await page.getByTestId('dataset-name-input').fill('Staff Roster');
    await page.getByTestId('import-confirm-button').click();

    await expect(page.getByRole('heading', { name: 'Datasets (2)' })).toBeVisible();
    await expect(
      page.locator('[data-testid="sidebar-active-dataset-name"]').first()
    ).toContainText('Staff Roster');
    await expect(page.getByRole('region', { name: 'Dataset Management' })).toContainText(
      '2 protected'
    );

    // 3. Verify Step 7 blocks sensitive column in Validator Playground
    await page.getByRole('button', { name: /DEVELOPER TOOLS/i }).click();
    await page.getByRole('button', { name: /VALIDATOR PLAYGROUND/i }).click();
    const sqlInput = page.locator('textarea').first();
    await sqlInput.fill('SELECT email FROM staff_roster');
    await page.getByRole('button', { name: /Validate SQL/i }).click();
    await expect(page.getByText(/STEP 7|BLOCKED|sensitive|protected/i).first()).toBeVisible();

    // 4. Reload browser -> verify custom dataset restored from real IndexedDB
    await page.reload();
    await expect(
      page.locator('[data-testid="sidebar-active-dataset-name"]').first()
    ).toContainText('Staff Roster');
    await expect(page.getByTestId('custom-dataset-active-notice')).toContainText('Staff Roster');

    // 5. Switch back to E-Commerce Demo -> reload -> verify Demo persists
    await openDatasetsPanel(page);
    await page.getByTestId('switch-dataset-demo_ecommerce').click();
    await expect(
      page.locator('[data-testid="sidebar-active-dataset-name"]').first()
    ).toContainText('E-Commerce Demo');

    await page.reload();
    await expect(
      page.locator('[data-testid="sidebar-active-dataset-name"]').first()
    ).toContainText('E-Commerce Demo');

    // 6. Switch back to Staff Roster, test delete cancel, then confirm delete
    await openDatasetsPanel(page);
    const customRow = page.locator('[data-testid^="dataset-row-csv_"]').first();
    await customRow.getByRole('button', { name: /Use Dataset/i }).click();
    await expect(
      page.locator('[data-testid="sidebar-active-dataset-name"]').first()
    ).toContainText('Staff Roster');

    await customRow.locator('[data-testid^="delete-dataset-"]').click();
    await expect(page.getByRole('alert', { name: 'Confirm Dataset Deletion' })).toBeVisible();
    await page.getByRole('alert', { name: 'Confirm Dataset Deletion' }).getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('heading', { name: 'Datasets (2)' })).toBeVisible();

    await customRow.locator('[data-testid^="delete-dataset-"]').click();
    await page.getByTestId('confirm-delete-dataset-button').click();
    await expect(page.getByRole('heading', { name: 'Datasets (1)' })).toBeVisible();
    await expect(
      page.locator('[data-testid="sidebar-active-dataset-name"]').first()
    ).toContainText('E-Commerce Demo');

    // Confirm deleted dataset stays gone after reload
    await page.reload();
    await openDatasetsPanel(page);
    await expect(page.getByRole('heading', { name: 'Datasets (1)' })).toBeVisible();
  });

  test('Multi-worksheet XLSX import via read-excel-file/browser Web Worker and reload persistence', async ({
    page,
  }) => {
    await waitForAppReady(page);
    await openDatasetsPanel(page);

    const xlsxBuffer = buildMultiSheetXlsxBuffer();
    await page.getByTestId('open-dataset-import-button').click();
    await page.getByTestId('dataset-file-input').setInputFiles({
      name: 'regional_metrics.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: xlsxBuffer,
    });

    // Multi-sheet selector must appear
    const radioGroup = page.getByRole('radiogroup', { name: 'Select Excel Worksheet' });
    await expect(radioGroup).toBeVisible();
    await radioGroup.getByRole('radio', { name: /RegionalSales/i }).click();
    await page.getByTestId('import-sheet-next-button').click();

    // Verify preview extracted sheet 2 columns & flagged Manager Email heuristically
    await expect(page.getByTestId('sensitive-toggle-manager_email')).toBeChecked();
    await expect(page.getByRole('dialog')).toContainText('North');
    await expect(page.getByRole('dialog')).toContainText('4200');
    await page.getByTestId('import-confirm-button').click();

    await expect(page.getByRole('heading', { name: 'Datasets (2)' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Dataset Management' })).toContainText(
      'Sheet: RegionalSales'
    );

    // Reload restores XLSX dataset snapshot from real IndexedDB
    await page.reload();
    await expect(
      page.locator('[data-testid="sidebar-active-dataset-name"]').first()
    ).toContainText('regional_metrics (RegionalSales)');
  });

  test('Handles unavailable IndexedDB gracefully with explicit warning banner', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'indexedDB', {
        get() {
          return undefined;
        },
        configurable: true,
      });
    });

    await page.goto('/');
    await expect(page.getByTestId('global-storage-warning-banner')).toContainText(
      /IndexedDB is unavailable/i
    );
    await expect(
      page.locator('[data-testid="sidebar-active-dataset-name"]').first()
    ).toContainText('E-Commerce Demo');
  });

  test('Handles IndexedDB QuotaExceededError during import without falsely claiming save', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const originalPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args: Parameters<typeof originalPut>) {
        if (this.name === 'snapshots' || this.name === 'datasets') {
          const err = new DOMException('Simulated quota exceeded', 'QuotaExceededError');
          throw err;
        }
        return originalPut.apply(this, args);
      };
    });

    await waitForAppReady(page);
    await openDatasetsPanel(page);

    await page.getByTestId('open-dataset-import-button').click();
    await page.getByTestId('dataset-file-input').setInputFiles({
      name: 'quota_fail.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('k,v\nalpha,10\n', 'utf8'),
    });
    await page.getByTestId('import-confirm-button').click();

    await expect(page.getByRole('dialog').getByRole('alert')).toContainText(/quota|storage/i);
    await page.getByTestId('import-cancel-button').click();
    await expect(page.getByRole('heading', { name: 'Datasets (1)' })).toBeVisible();
    await expect(
      page.locator('[data-testid="sidebar-active-dataset-name"]').first()
    ).toContainText('E-Commerce Demo');
  });

  test('Surfaces explicit error and avoids falsely activating custom dataset when persisted snapshot is missing', async ({
    page,
  }) => {
    await waitForAppReady(page);
    await openDatasetsPanel(page);

    await page.getByTestId('open-dataset-import-button').click();
    await page.getByTestId('dataset-file-input').setInputFiles({
      name: 'corrupt_snap.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('col_a,col_b\nfoo,1\n', 'utf8'),
    });
    await page.getByTestId('dataset-name-input').fill('Corrupt Snap');
    await page.getByTestId('import-confirm-button').click();
    await expect(
      page.locator('[data-testid="sidebar-active-dataset-name"]').first()
    ).toContainText('Corrupt Snap');

    // Remove the snapshot blob directly from real browser IndexedDB (simulating missing/corrupted snapshot)
    await page.evaluate(async () => {
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open('vimarsh_2_db');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['snapshots'], 'readwrite');
          tx.objectStore('snapshots').clear();
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      });
    });

    await page.reload();
    await expect(page.getByTestId('global-storage-error-banner')).toContainText(
      /Failed to restore saved dataset/i
    );
    await expect(
      page.locator('[data-testid="sidebar-active-dataset-name"]').first()
    ).toContainText('E-Commerce Demo');
  });
});
