'use client';

import React, { useState } from 'react';
import { printerService } from '../../lib/printing/printer-service';
import { PrintFormat, PrinterSelectionSource } from '../../lib/printing/types';
import { useWorkstationPrinters } from '../../lib/printing/use-lpm-print';

interface PrinterSettingsModalProps {
  open: boolean;
  onClose: () => void;
}

const FORMAT_ROWS: Array<{
  format: PrintFormat;
  title: string;
  subtitle: string;
}> = [
  {
    format: 'THERMAL_80',
    title: 'Imprimante tickets (Thermique 80 mm)',
    subtitle: 'Tickets de vente, bons de promesse, reçus, Tickets X / Z',
  },
  {
    format: 'A4',
    title: 'Imprimante documents (A4)',
    subtitle: 'Factures, commandes, réceptions, inventaires, planches étiquettes A4 (4×10)',
  },
  {
    format: 'LABEL_ROLL',
    title: 'Étiqueteuse (Rouleau 50×30 mm)',
    subtitle: 'Étiquettes produits code-barres / QR sur rouleau thermique',
  },
];

function sourceLabel(source: PrinterSelectionSource): { text: string; className: string } {
  switch (source) {
    case 'manual':
      return { text: 'Forcée sur ce poste', className: 'bg-blue-100 text-blue-800' };
    case 'auto':
      return { text: 'Auto-détectée', className: 'bg-emerald-100 text-emerald-800' };
    case 'default_fallback':
      return { text: 'Défaut Windows', className: 'bg-amber-100 text-amber-800' };
    default:
      return { text: 'Non détectée', className: 'bg-red-100 text-red-800' };
  }
}

/**
 * Modale de configuration des imprimantes du POSTE PHYSIQUE courant.
 * À intégrer dans votre navbar ou écran Paramètres Loga Pharma.
 */
export function PrinterSettingsModal({ open, onClose }: PrinterSettingsModalProps) {
  const { isDesktop, isLoading, state, error, refresh, setOverride, resetOverrides, printTestPage } =
    useWorkstationPrinters();
  const [testingFormat, setTestingFormat] = useState<PrintFormat | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  if (!open) return null;

  const handleTest = async (format: PrintFormat) => {
    setTestingFormat(format);
    setFeedback(null);
    try {
      const res = await printTestPage(format);
      if (res.success) {
        setFeedback({
          type: 'ok',
          text: `Test ${format} envoyé silencieusement sur « ${res.printerUsed} » (${res.durationMs ?? 0} ms).`,
        });
      } else {
        setFeedback({
          type: 'err',
          text: res.errorMessage || "Échec de l'impression de la page de test.",
        });
      }
    } finally {
      setTestingFormat(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Configuration des imprimantes du poste"
    >
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl bg-white p-6 shadow-2xl">
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 pb-4">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">
              Imprimantes de ce poste physique
            </h2>
            <p className="mt-0.5 text-sm text-slate-500">
              {isDesktop && state
                ? `Poste : ${state.workstationName} · Lanceur bureau v${state.appVersion} (impression directe active)`
                : 'Mode navigateur standard (repli window.print)'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-200 px-3 py-1.5 text-sm font-medium text-slate-600 hover:bg-slate-50"
          >
            Fermer
          </button>
        </div>

        {!isDesktop ? (
          <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
            <p className="font-semibold">Impression directe silencieuse non active dans ce navigateur.</p>
            <p className="mt-1">
              Ouvrez Loga Pharma depuis l&apos;icône bureau <strong>« Loga Pharma »</strong> sur ce
              poste Windows pour détecter automatiquement les imprimantes USB et supprimer la
              fenêtre d&apos;impression.
            </p>
          </div>
        ) : (
          <>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-slate-500">
                Ces réglages sont liés à cet ordinateur (pas à l&apos;utilisateur connecté).
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={isLoading}
                  onClick={() => void refresh(true)}
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  {isLoading ? 'Actualisation…' : 'Rafraîchir USB'}
                </button>
                <button
                  type="button"
                  disabled={isLoading}
                  onClick={() => void resetOverrides()}
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  Remettre en Auto
                </button>
                <button
                  type="button"
                  onClick={() => void printerService.openDesktopServerSetup()}
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Serveur LAN…
                </button>
              </div>
            </div>

            {state && !state.pdfEngineReady && (
              <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
                Moteur SumatraPDF absent sur ce poste : les impressions PDF utilisent le mode de
                secours Chromium.
              </div>
            )}

            {error && (
              <div className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
                {error}
              </div>
            )}

            {feedback && (
              <div
                className={`mt-3 rounded-lg border p-3 text-sm ${
                  feedback.type === 'ok'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                    : 'border-red-200 bg-red-50 text-red-800'
                }`}
              >
                {feedback.text}
              </div>
            )}

            <div className="mt-4 space-y-3">
              {state &&
                FORMAT_ROWS.map((row) => {
                  const res = state.resolved[row.format];
                  const badge = sourceLabel(res.source);
                  const manualValue = state.overrides[row.format] ?? '';

                  return (
                    <div
                      key={row.format}
                      className="rounded-xl border border-slate-200 bg-slate-50/70 p-4"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="text-sm font-semibold text-slate-900">{row.title}</div>
                          <div className="text-xs text-slate-500">{row.subtitle}</div>
                        </div>
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${badge.className}`}
                        >
                          {badge.text}
                        </span>
                      </div>

                      <div className="mt-3 flex flex-wrap items-center gap-2">
                        <select
                          value={manualValue}
                          onChange={(e) =>
                            void setOverride(row.format, e.target.value ? e.target.value : null)
                          }
                          className="min-w-[240px] flex-1 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
                        >
                          <option value="">
                            Automatique (
                            {res.source !== 'manual' && res.printer
                              ? res.printer.displayName
                              : 'Auto'}
                            )
                          </option>
                          {state.printers.map((p) => {
                            const tags: string[] = [];
                            if (p.detectedCategory !== 'UNKNOWN') tags.push(p.detectedCategory);
                            if (p.paperSizeMm) {
                              tags.push(`${p.paperSizeMm.widthMm}×${p.paperSizeMm.heightMm}mm`);
                            }
                            if (p.isVirtual) tags.push('Virtuelle');
                            if (p.isOffline) tags.push('Hors-ligne');
                            const suffix = tags.length > 0 ? ` [${tags.join(' · ')}]` : '';
                            return (
                              <option key={p.name} value={p.name}>
                                {p.displayName}
                                {suffix}
                              </option>
                            );
                          })}
                        </select>

                        <button
                          type="button"
                          disabled={!res.printerName || testingFormat !== null}
                          onClick={() => void handleTest(row.format)}
                          className="rounded-lg bg-teal-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-teal-800 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {testingFormat === row.format ? 'Impression…' : 'Tester'}
                        </button>
                      </div>

                      {res.warning && (
                        <p className="mt-2 text-xs text-amber-800">⚠ {res.warning}</p>
                      )}
                      {res.printer && res.printer.detectionReasons.length > 0 && (
                        <p className="mt-1.5 text-[11px] text-slate-500">
                          {res.printer.detectionReasons.join(' · ')}
                        </p>
                      )}
                    </div>
                  );
                })}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
