import { useEffect, useId, useRef, useState } from 'react';
import { generateAndSendInvoicePdf } from '../utils/invoicePdf';
import type { Building, ClusterConfig, PoolState } from '../types';
import {
  BULK_RATE_PER_10KL,
  SAVINGS_PER_KL,
  SOLO_SURGE_RATE_PER_10KL,
  TANKER,
} from '../types';


interface SplitInvoiceModalProps {
  isOpen: boolean;
  onClose: () => void;
  cluster: ClusterConfig;
  buildings: Building[];
  poolState: PoolState;
  tankerPlate: string;
  generatedAt: string;
}

interface InvoiceRow {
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

function escapeCsvCell(value: string | number): string {
  const str = String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export default function SplitInvoiceModal({
  isOpen,
  onClose,
  cluster,
  buildings,
  poolState,
  tankerPlate,
  generatedAt,
}: SplitInvoiceModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const tableCaptionId = useId();
  const [sendingTg, setSendingTg] = useState<'IDLE' | 'SENDING' | 'SENT' | 'ERROR'>('IDLE');

  const handleSendPdfToTelegram = async () => {
    setSendingTg('SENDING');
    const ok = await generateAndSendInvoicePdf({
      cluster,
      buildings,
      poolState,
      tankerPlate: effectiveTanker,
      generatedAt,
    });
    setSendingTg(ok ? 'SENT' : 'ERROR');
    setTimeout(() => setSendingTg('IDLE'), 3000);
  };

  // Sync React isOpen prop with native <dialog> showModal() / close()
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [isOpen]);

  // Fallback light-dismiss for browsers without <dialog closedby="any">
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;

    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      );
    };

    let pressedOutside = false;
    const onPointerDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e)) {
        dialog.close();
      }
      pressedOutside = false;
    };

    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('pointerup', onPointerUp);
    return () => {
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
    };
  }, []);

  const rows: InvoiceRow[] = buildings.map((b) => {
    const orderedLiters = b.orderedLiters;
    const verifiedLiters = b.deliveredLiters;
    const bulkCostInr = Math.round((orderedLiters / 10000) * BULK_RATE_PER_10KL);
    const soloSurgeInr = Math.round((orderedLiters / 10000) * SOLO_SURGE_RATE_PER_10KL);
    const deficitLiters =
      orderedLiters > verifiedLiters ? orderedLiters - verifiedLiters : 0;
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

  const effectiveTanker = tankerPlate && tankerPlate !== '—' ? tankerPlate : TANKER;

  const handleDownloadCsv = () => {
    const headers = [
      'Cluster',
      'Pool State',
      'Tanker Plate',
      'Society',
      'Society ID',
      'Pool Role',
      'Ordered Liters (L)',
      'ESP32-Verified Liters (L)',
      'Bulk Rate Charge @ Rs.950/10kL (INR)',
      'Solo Surge Equivalent @ Rs.1350/10kL (INR)',
      'Auto-Withheld Fraud Deduction (INR)',
      'Net Payable (INR)',
      'Cluster Savings (INR)',
      'Audit Status',
    ];

    const dataRows = rows.map((r) => [
      cluster.dropdownLabel,
      poolState,
      effectiveTanker,
      r.building.name,
      r.building.id,
      r.building.isClusterLead ? 'Cluster Lead' : 'Member',
      r.orderedLiters,
      r.verifiedLiters,
      r.bulkCostInr,
      r.soloSurgeInr,
      r.fraudDeductionInr,
      r.netPayableInr,
      r.clusterSavingsInr,
      r.statusText,
    ]);

    const totalRow = [
      cluster.dropdownLabel,
      poolState,
      effectiveTanker,
      'CLUSTER TOTAL',
      'ALL',
      '-',
      totals.orderedLiters,
      totals.verifiedLiters,
      totals.bulkCostInr,
      totals.soloSurgeInr,
      totals.fraudDeductionInr,
      totals.netPayableInr,
      totals.clusterSavingsInr,
      poolState === 'DISPUTED' ? 'FRAUD DEDUCTION APPLIED' : 'SETTLED',
    ];

    const csvLines = [headers, ...dataRows, totalRow]
      .map((line) => line.map(escapeCsvCell).join(','))
      .join('\r\n');

    const blob = new Blob(['\uFEFF' + csvLines], {
      type: 'text/csv;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const safeCluster = cluster.code.replace(/[^A-Za-z0-9_-]/g, '_');
    const dateStamp = new Date().toISOString().slice(0, 10);
    link.href = url;
    link.download = `jalmitra-split-invoice-${safeCluster}-${dateStamp}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handlePrint = () => {
    window.print();
  };

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: 'any' } as Record<string, string>)}
      aria-labelledby={titleId}
      className="split-invoice-dialog"
      onClose={() => {
        if (dialogRef.current) {
          dialogRef.current.returnValue = '';
        }
        onClose();
      }}
    >
      {/* Modal Header */}
      <div className="invoice-header">
        <div>
          <div className="invoice-kicker">
            JALMITRA ESCROW &amp; IOT SETTLEMENT LEDGER • {cluster.code}
          </div>
          <h1 id={titleId} className="invoice-title">
            Society Split-Invoice &amp; ESP32 Audit Receipt
          </h1>
          <div className="invoice-meta">
            <span>
              Cluster: <strong>{cluster.dropdownLabel}</strong>
            </span>
            <span>
              Tanker: <strong>{effectiveTanker}</strong>
            </span>
            <span>
              State: <strong>{poolState}</strong>
            </span>
            <span>
              Generated: <strong>{generatedAt}</strong>
            </span>
          </div>
        </div>

        <button
          type="button"
          onClick={() => dialogRef.current?.close()}
          aria-label="Close split invoice modal"
          className="no-print invoice-close-btn"
          autoFocus
        >
          ✕ Close
        </button>
      </div>

      {/* Status Alert Banner */}
      {poolState === 'DISPUTED' && totals.fraudDeductionInr > 0 && (
        <div className="invoice-alert invoice-alert-disputed">
          <strong>🚨 Short-Delivery Fraud Penalty Enforced:</strong> ESP32 flow sensor
          detected a{' '}
          <strong>
            {(totals.orderedLiters - totals.verifiedLiters).toLocaleString()} L
          </strong>{' '}
          delivery shortfall. Auto-withheld{' '}
          <strong>₹{totals.fraudDeductionInr.toLocaleString()}</strong> from vendor
          payout.
        </div>
      )}

      {totals.orderedLiters === 0 && (
        <div className="invoice-alert invoice-alert-info">
          <strong>ℹ️ Pre-Dispatch Snapshot:</strong> No tanker orders are finalized yet
          in {cluster.code}. Run stages 1–3 to populate live ordered and ESP32-verified
          volumes.
        </div>
      )}

      {/* Summary KPI Strip */}
      <div className="invoice-kpis">
        <div className="invoice-kpi-card">
          <div className="invoice-kpi-label">ESP32-Verified / Ordered</div>
          <div className="invoice-kpi-value">
            {totals.verifiedLiters.toLocaleString()} /{' '}
            {totals.orderedLiters.toLocaleString()} L
          </div>
        </div>
        <div className="invoice-kpi-card">
          <div className="invoice-kpi-label">Solo Surge Equivalent (₹1,350/10kL)</div>
          <div className="invoice-kpi-value" style={{ color: '#94a3b8' }}>
            ₹{totals.soloSurgeInr.toLocaleString()}
          </div>
        </div>
        <div className="invoice-kpi-card">
          <div className="invoice-kpi-label">Fraud Deduction Withheld</div>
          <div
            className="invoice-kpi-value"
            style={{ color: totals.fraudDeductionInr > 0 ? '#f87171' : '#94a3b8' }}
          >
            ₹{totals.fraudDeductionInr.toLocaleString()}
          </div>
        </div>
        <div className="invoice-kpi-card">
          <div className="invoice-kpi-label">Net Vendor Payable</div>
          <div className="invoice-kpi-value" style={{ color: '#38bdf8' }}>
            ₹{totals.netPayableInr.toLocaleString()}
          </div>
        </div>
        <div className="invoice-kpi-card">
          <div className="invoice-kpi-label">Cluster Savings vs Solo</div>
          <div className="invoice-kpi-value" style={{ color: '#10b981' }}>
            ₹{totals.clusterSavingsInr.toLocaleString()}
          </div>
        </div>
      </div>

      {/* Itemized Financial Settlement Table */}
      <div
        tabIndex={0}
        role="region"
        aria-labelledby={tableCaptionId}
        className="invoice-table-wrapper"
      >
        <table className="invoice-table">
          <caption id={tableCaptionId} className="invoice-table-caption">
            Itemized Per-Society Tanker Split Settlement ({cluster.code})
          </caption>
          <thead>
            <tr>
              <th scope="col">Society</th>
              <th scope="col">Ordered Liters</th>
              <th scope="col">ESP32-Verified Liters</th>
              <th scope="col">Bulk Rate (₹950 / 10,000 L)</th>
              <th scope="col">Solo Surge Rate (₹1,350 / 10,000 L)</th>
              <th scope="col">Auto-Withheld Fraud Deduction</th>
              <th scope="col">Net Payable (₹)</th>
              <th scope="col">Cluster Savings</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const isDisputedRow =
                poolState === 'DISPUTED' && r.fraudDeductionInr > 0;
              return (
                <tr key={r.building.id}>
                  <th scope="row">
                    <div className="invoice-society-name">
                      {r.building.name}
                      {r.building.isClusterLead && (
                        <span className="invoice-lead-pill">★ LEAD</span>
                      )}
                    </div>
                    <div className="invoice-society-sub">
                      {r.building.id} • {r.statusText}
                    </div>
                  </th>
                  <td>{r.orderedLiters.toLocaleString()} L</td>
                  <td
                    style={{
                      color: isDisputedRow ? '#f87171' : '#38bdf8',
                      fontWeight: 600,
                    }}
                  >
                    {r.verifiedLiters.toLocaleString()} L
                  </td>
                  <td>₹{r.bulkCostInr.toLocaleString()}</td>
                  <td style={{ color: '#94a3b8' }}>
                    ₹{r.soloSurgeInr.toLocaleString()}
                  </td>
                  <td
                    style={{
                      color: isDisputedRow ? '#ef4444' : '#64748b',
                      fontWeight: isDisputedRow ? 700 : 400,
                    }}
                  >
                    {isDisputedRow
                      ? `-₹${r.fraudDeductionInr.toLocaleString()} (Withheld)`
                      : '₹0'}
                  </td>
                  <td style={{ fontWeight: 700 }}>
                    ₹{r.netPayableInr.toLocaleString()}
                  </td>
                  <td style={{ color: '#10b981', fontWeight: 700 }}>
                    ₹{r.clusterSavingsInr.toLocaleString()}
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">Cluster Total ({buildings.length} Societies)</th>
              <td>{totals.orderedLiters.toLocaleString()} L</td>
              <td>{totals.verifiedLiters.toLocaleString()} L</td>
              <td>₹{totals.bulkCostInr.toLocaleString()}</td>
              <td>₹{totals.soloSurgeInr.toLocaleString()}</td>
              <td
                style={{
                  color: totals.fraudDeductionInr > 0 ? '#ef4444' : undefined,
                }}
              >
                {totals.fraudDeductionInr > 0
                  ? `-₹${totals.fraudDeductionInr.toLocaleString()}`
                  : '₹0'}
              </td>
              <td>₹{totals.netPayableInr.toLocaleString()}</td>
              <td style={{ color: '#10b981' }}>
                ₹{totals.clusterSavingsInr.toLocaleString()}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>

      {/* Export Footer */}
      <div className="invoice-footer">
        <div className="invoice-footnote">
          Verified via YF-DN40 Hall-Effect Flow Meter • Bulk Pool Rate ₹950 / 10,000 L
          vs Solo Surge ₹1,350 / 10,000 L
        </div>
        <div className="no-print invoice-actions">
          <button
            type="button"
            onClick={handleDownloadCsv}
            className="invoice-btn invoice-btn-csv"
          >
            ⬇ Download CSV Ledger
          </button>
          <button
            type="button"
            onClick={handlePrint}
            className="invoice-btn invoice-btn-print"
          >
            🖨 Print / Save PDF Receipt
          </button>
          <button
            type="button"
            onClick={handleSendPdfToTelegram}
            disabled={sendingTg === 'SENDING'}
            className="invoice-btn invoice-btn-print"
          >
            {sendingTg === 'SENDING'
              ? '⏳ Uploading PDF...'
              : sendingTg === 'SENT'
              ? '✅ Sent to Telegram!'
              : sendingTg === 'ERROR'
              ? '❌ Upload Failed'
              : '📤 Send PDF to Telegram'}
          </button> 
        </div>
      </div>
    </dialog>
  );
}
