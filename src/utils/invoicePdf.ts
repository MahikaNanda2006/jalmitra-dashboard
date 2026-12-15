import type { Building, ClusterConfig, PoolState } from '../types';
import {
  BULK_RATE_PER_10KL,
  SAVINGS_PER_KL,
  SOLO_SURGE_RATE_PER_10KL,
  TANKER,
} from '../types';

export const TELEGRAM_BOT_TOKEN = '8796210486:AAFl76LwlAuwdQHc8dGZ1-Ufid0XTw8iPgo';
export const TELEGRAM_CHAT_ID = '-1005768127986';

export interface InvoiceRow {
  building: Building;
  orderedLiters: number;
  verifiedLiters: number;
  bulkCostInr: number;
  soloSurgeInr: number;
  fraudDeductionInr: number;
  netPayableInr: number;
  clusterSavingsInr: number;
  deficitLiters: number;
  statusText: string;
}

export interface InvoiceTotals {
  orderedLiters: number;
  verifiedLiters: number;
  bulkCostInr: number;
  soloSurgeInr: number;
  fraudDeductionInr: number;
  netPayableInr: number;
  clusterSavingsInr: number;
}

export function computeInvoiceData(buildings: Building[], poolState: PoolState): {
  rows: InvoiceRow[];
  totals: InvoiceTotals;
} {
  const rows: InvoiceRow[] = buildings.map((b) => {
    const orderedLiters = b.orderedLiters;
    const verifiedLiters = b.deliveredLiters;
    const bulkCostInr = Math.round((orderedLiters / 10000) * BULK_RATE_PER_10KL);
    const soloSurgeInr = Math.round((orderedLiters / 10000) * SOLO_SURGE_RATE_PER_10KL);
    const deficitLiters = orderedLiters > verifiedLiters ? orderedLiters - verifiedLiters : 0;
    const isFraudDisputed = poolState === 'DISPUTED' && deficitLiters > 0;
    const fraudDeductionInr = isFraudDisputed
      ? Math.round((deficitLiters / 1000) * SAVINGS_PER_KL)
      : 0;
    const netPayableInr = Math.max(0, bulkCostInr - fraudDeductionInr);
    const clusterSavingsInr = Math.max(0, soloSurgeInr - bulkCostInr);

    let statusText = 'Opted Out';
    if (orderedLiters > 0) {
      if (isFraudDisputed) {
        statusText = `DISPUTED (-${deficitLiters.toLocaleString()} L)`;
      } else if (verifiedLiters >= orderedLiters) {
        statusText = '100% ESP32 Verified';
      } else if (poolState === 'UNLOADING') {
        statusText = 'Unloading Live';
      } else {
        statusText = 'Scheduled';
      }
    }

    return {
      building: b,
      orderedLiters,
      verifiedLiters,
      bulkCostInr,
      soloSurgeInr,
      fraudDeductionInr,
      netPayableInr,
      clusterSavingsInr,
      deficitLiters,
      statusText,
    };
  });

  const totals = rows.reduce(
    (acc, r) => ({
      orderedLiters: acc.orderedLiters + r.orderedLiters,
      verifiedLiters: acc.verifiedLiters + r.verifiedLiters,
      bulkCostInr: acc.bulkCostInr + r.bulkCostInr,
      soloSurgeInr: acc.soloSurgeInr + r.soloSurgeInr,
      fraudDeductionInr: acc.fraudDeductionInr + r.fraudDeductionInr,
      netPayableInr: acc.netPayableInr + r.netPayableInr,
      clusterSavingsInr: acc.clusterSavingsInr + r.clusterSavingsInr,
    }),
    {
      orderedLiters: 0,
      verifiedLiters: 0,
      bulkCostInr: 0,
      soloSurgeInr: 0,
      fraudDeductionInr: 0,
      netPayableInr: 0,
      clusterSavingsInr: 0,
    }
  );

  return { rows, totals };
}

function escapePdfText(str: string): string {
  // Replace non-ASCII symbols (like ₹) with ASCII-safe equivalents for standard PDF Type1 Helvetica
  const ascii = str.replace(/₹/g, 'Rs. ').replace(/[^\x20-\x7E]/g, '-');
  return ascii.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Generates a clean, formatted A4 PDF Blob in pure TypeScript with zero external libraries.
 */
export function buildInvoicePdfBlob(params: {
  cluster: ClusterConfig;
  buildings: Building[];
  poolState: PoolState;
  tankerPlate: string;
  generatedAt: string;
}): Blob {
  const { cluster, buildings, poolState, tankerPlate, generatedAt } = params;
  const { rows, totals } = computeInvoiceData(buildings, poolState);
  const effectiveTanker = tankerPlate && tankerPlate !== '—' ? tankerPlate : TANKER;

  const ops: string[] = [];
  const addText = (x: number, y: number, size: number, bold: boolean, text: string, rgb = '0.06 0.09 0.16') => {
    ops.push('BT');
    ops.push(`/${bold ? 'F2' : 'F1'} ${size} Tf`);
    ops.push(`${rgb} rg`);
    ops.push(`1 0 0 1 ${x} ${y} Tm`);
    ops.push(`(${escapePdfText(text)}) Tj`);
    ops.push('ET');
  };
  const addRect = (x: number, y: number, w: number, h: number, fillRgb: string) => {
    ops.push(`${fillRgb} rg`);
    ops.push(`${x} ${y} ${w} ${h} re f`);
  };
  const addLine = (x1: number, y1: number, x2: number, y2: number, strokeRgb = '0.80 0.84 0.88') => {
    ops.push(`${strokeRgb} RG`);
    ops.push('0.75 w');
    ops.push(`${x1} ${y1} m ${x2} ${y2} l S`);
  };

  // Header Banner
  addRect(36, 735, 523, 72, '0.06 0.09 0.16');
  addText(50, 786, 9, true, `JALMITRA ESCROW & IOT SETTLEMENT LEDGER  |  ${cluster.code}`, '0.22 0.74 0.97');
  addText(50, 766, 15, true, 'Society Split-Invoice & ESP32 Audit Receipt', '1 1 1');
  addText(
    50,
    748,
    9,
    false,
    `Cluster: ${cluster.dropdownLabel}   |   Tanker: ${effectiveTanker}   |   State: ${poolState}   |   Generated: ${generatedAt}`,
    '0.80 0.84 0.88'
  );

  let y = 712;

  // Fraud Banner if DISPUTED
  if (poolState === 'DISPUTED' && totals.fraudDeductionInr > 0) {
    const deficit = totals.orderedLiters - totals.verifiedLiters;
    addRect(36, y - 16, 523, 26, '0.99 0.89 0.89');
    addText(
      46,
      y - 7,
      9,
      true,
      `SHORT-DELIVERY FRAUD PENALTY: ${deficit.toLocaleString()} L shortfall detected. Auto-withheld Rs. ${totals.fraudDeductionInr.toLocaleString()} from vendor payout.`,
      '0.72 0.11 0.11'
    );
    y -= 36;
  }

  // KPI Summary Box
  addRect(36, y - 38, 523, 46, '0.95 0.96 0.98');
  addText(48, y - 10, 8, true, 'ESP32 VERIFIED / ORDERED', '0.39 0.45 0.55');
  addText(48, y - 26, 10, true, `${totals.verifiedLiters.toLocaleString()} / ${totals.orderedLiters.toLocaleString()} L`);

  addText(195, y - 10, 8, true, 'FRAUD WITHHELD', '0.39 0.45 0.55');
  addText(
    195,
    y - 26,
    10,
    true,
    `Rs. ${totals.fraudDeductionInr.toLocaleString()}`,
    totals.fraudDeductionInr > 0 ? '0.86 0.15 0.15' : '0.06 0.09 0.16'
  );

  addText(315, y - 10, 8, true, 'NET VENDOR PAYABLE', '0.39 0.45 0.55');
  addText(315, y - 26, 10, true, `Rs. ${totals.netPayableInr.toLocaleString()}`, '0.01 0.52 0.78');

  addText(445, y - 10, 8, true, 'CLUSTER SAVINGS', '0.39 0.45 0.55');
  addText(445, y - 26, 10, true, `Rs. ${totals.clusterSavingsInr.toLocaleString()}`, '0.02 0.59 0.41');

  y -= 64;

  // Table Header
  addRect(36, y - 6, 523, 22, '0.12 0.16 0.23');
  addText(44, y + 1, 8, true, 'SOCIETY', '1 1 1');
  addText(175, y + 1, 8, true, 'ORDERED', '1 1 1');
  addText(235, y + 1, 8, true, 'VERIFIED', '1 1 1');
  addText(295, y + 1, 8, true, 'BULK COST', '1 1 1');
  addText(360, y + 1, 8, true, 'WITHHELD', '1 1 1');
  addText(425, y + 1, 8, true, 'NET PAYABLE', '1 1 1');
  addText(495, y + 1, 8, true, 'SAVINGS', '1 1 1');

  y -= 24;

  // Table Rows
  rows.forEach((r) => {
    const leadTag = r.building.isClusterLead ? ' [LEAD]' : '';
    addText(44, y, 9, true, `${r.building.name}${leadTag}`);
    addText(44, y - 11, 7.5, false, `${r.building.id} - ${r.statusText}`, '0.39 0.45 0.55');
    addText(175, y - 4, 8.5, false, `${r.orderedLiters.toLocaleString()} L`);
    addText(235, y - 4, 8.5, true, `${r.verifiedLiters.toLocaleString()} L`, '0.01 0.52 0.78');
    addText(295, y - 4, 8.5, false, `Rs. ${r.bulkCostInr.toLocaleString()}`);
    addText(
      360,
      y - 4,
      8.5,
      r.fraudDeductionInr > 0,
      r.fraudDeductionInr > 0 ? `-Rs. ${r.fraudDeductionInr.toLocaleString()}` : 'Rs. 0',
      r.fraudDeductionInr > 0 ? '0.86 0.15 0.15' : '0.39 0.45 0.55'
    );
    addText(425, y - 4, 8.5, true, `Rs. ${r.netPayableInr.toLocaleString()}`);
    addText(495, y - 4, 8.5, true, `Rs. ${r.clusterSavingsInr.toLocaleString()}`, '0.02 0.59 0.41');

    addLine(36, y - 18, 559, y - 18);
    y -= 30;
  });

  // Totals Row
  addRect(36, y - 8, 523, 22, '0.93 0.95 0.97');
  addText(44, y, 8.5, true, `CLUSTER TOTAL (${buildings.length})`);
  addText(175, y, 8.5, true, `${totals.orderedLiters.toLocaleString()} L`);
  addText(235, y, 8.5, true, `${totals.verifiedLiters.toLocaleString()} L`);
  addText(295, y, 8.5, true, `Rs. ${totals.bulkCostInr.toLocaleString()}`);
  addText(
    360,
    y,
    8.5,
    true,
    totals.fraudDeductionInr > 0 ? `-Rs. ${totals.fraudDeductionInr.toLocaleString()}` : 'Rs. 0',
    totals.fraudDeductionInr > 0 ? '0.86 0.15 0.15' : '0.06 0.09 0.16'
  );
  addText(425, y, 8.5, true, `Rs. ${totals.netPayableInr.toLocaleString()}`);
  addText(495, y, 8.5, true, `Rs. ${totals.clusterSavingsInr.toLocaleString()}`, '0.02 0.59 0.41');

  // Footer
  addText(
    36,
    52,
    8,
    false,
    'Verified via YF-DN40 Hall-Effect Flow Meter  |  Bulk Pool Rate Rs. 950 / 10,000 L vs Solo Surge Rs. 1,350 / 10,000 L',
    '0.39 0.45 0.55'
  );

  // Assemble valid PDF 1.4 structure with accurate byte offsets
  const stream = ops.join('\n');
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n',
    `6 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;

  return new Blob([pdf], { type: 'application/pdf' });
}

export async function generateAndSendInvoicePdf(params: {
  cluster: ClusterConfig;
  buildings: Building[];
  poolState: PoolState;
  tankerPlate: string;
  generatedAt?: string;
}): Promise<boolean> {
  const generatedAt =
    params.generatedAt || new Date().toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  const pdfBlob = buildInvoicePdfBlob({ ...params, generatedAt });
  const { totals } = computeInvoiceData(params.buildings, params.poolState);
  const effectiveTanker =
    params.tankerPlate && params.tankerPlate !== '—' ? params.tankerPlate : TANKER;

  const safeCluster = params.cluster.code.replace(/[^A-Za-z0-9_-]/g, '_');
  const dateStamp = new Date().toISOString().slice(0, 10);
  const filename = `JalMitra-Audit-Invoice-${safeCluster}-${dateStamp}.pdf`;

  const statusEmoji = params.poolState === 'DISPUTED' ? '🚨' : '✅';
  const caption =
    `${statusEmoji} *JalMitra Split-Invoice & ESP32 Audit (${params.cluster.code})*\n` +
    `• *Status:* ${params.poolState}\n` +
    `• *Tanker:* \`${effectiveTanker}\`\n` +
    `• *Verified / Ordered:* ${totals.verifiedLiters.toLocaleString()} / ${totals.orderedLiters.toLocaleString()} L\n` +
    `• *Net Payable:* ₹${totals.netPayableInr.toLocaleString()} (Saved ₹${totals.clusterSavingsInr.toLocaleString()})`;

  const formData = new FormData();
  formData.append('chat_id', TELEGRAM_CHAT_ID);
  formData.append('document', pdfBlob, filename);
  formData.append('caption', caption);
  formData.append('parse_mode', 'Markdown');

  try {
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendDocument`, {
      method: 'POST',
      body: formData,
    });
    return res.ok;
  } catch (err) {
    console.error('Telegram sendDocument error:', err);
    return false;
  }
}