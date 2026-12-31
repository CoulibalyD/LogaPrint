'use client';

import React, { useState } from 'react';
import { useWorkstationPrinters } from '../../lib/printing/use-lpm-print';
import { PrinterSettingsModal } from './PrinterSettingsModal';

/**
 * Pastille discrète à placer dans la barre de navigation de Loga Pharma.
 * Indique si l'impression directe silencieuse est active et ouvre la configuration du poste.
 */
export function PrinterStatusBadge() {
  const { isDesktop, state } = useWorkstationPrinters();
  const [open, setOpen] = useState(false);

  const thermalReady = Boolean(state?.resolved.THERMAL_80.printerName);
  const a4Ready = Boolean(state?.resolved.A4.printerName);
  const hasAnyWarning = Boolean(
    state &&
      (state.resolved.THERMAL_80.warning ||
        state.resolved.A4.warning ||
        state.resolved.LABEL_ROLL.warning),
  );

  const dotColor = !isDesktop
    ? 'bg-slate-400'
    : hasAnyWarning
      ? 'bg-amber-500'
      : thermalReady || a4Ready
        ? 'bg-emerald-500'
        : 'bg-red-500';

  const label = !isDesktop
    ? 'Impression navigateur'
    : thermalReady && a4Ready
      ? 'Imprimantes OK'
      : thermalReady
        ? 'Thermique OK'
        : a4Ready
          ? 'A4 OK'
          : 'Aucune imprimante';

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="Configurer les imprimantes de ce poste physique"
        className="inline-flex items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 shadow-sm hover:bg-slate-50"
      >
        <span className={`h-2 w-2 rounded-full ${dotColor}`} />
        <span>{label}</span>
      </button>

      <PrinterSettingsModal open={open} onClose={() => setOpen(false)} />
    </>
  );
}
