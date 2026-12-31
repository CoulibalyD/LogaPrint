import { Component, OnDestroy, OnInit } from '@angular/core';
import { MatDialogRef } from '@angular/material/dialog';
import { Subject } from 'rxjs';
import { takeUntil } from 'rxjs/operators';
import { LpmPrinterService } from '../lpm-printer.service';
import {
    DetectedPrinter,
    FormatResolution,
    PrintFormat,
    PrinterSelectionSource,
    WorkstationPrinterState
} from '../types';

interface FormatRowConfig {
    format: PrintFormat;
    title: string;
    subtitle: string;
}

@Component({
    selector: 'lpm-printer-settings-dialog',
    templateUrl: './printer-settings-dialog.component.html',
    styleUrls: ['./printer-settings-dialog.component.scss']
})
export class PrinterSettingsDialogComponent implements OnInit, OnDestroy {
    readonly formatRows: FormatRowConfig[] = [
        {
            format: 'A4',
            title: 'Imprimante documents (A4)',
            subtitle: 'Bordereaux, reçus A4, factures, fiches, balances, états comptables et PDF'
        },
        {
            format: 'THERMAL_80',
            title: 'Imprimante tickets (Thermique 80 mm)',
            subtitle: 'Tickets de caisse et reçus thermiques 80 mm / 58 mm'
        },
        {
            format: 'LABEL_ROLL',
            title: 'Étiqueteuse (Rouleau 50×30 mm)',
            subtitle: 'Étiquettes code-barres / QR sur rouleau thermique'
        }
    ];

    isDesktop = false;
    isLoading = false;
    state: WorkstationPrinterState | null = null;
    error: string | null = null;
    testingFormat: PrintFormat | null = null;
    feedback: { type: 'ok' | 'err'; text: string } | null = null;

    private readonly destroy$ = new Subject<void>();

    constructor(
        private readonly dialogRef: MatDialogRef<PrinterSettingsDialogComponent>,
        private readonly lpmPrinter: LpmPrinterService
    ) {
        this.isDesktop = this.lpmPrinter.isDesktop;
    }

    ngOnInit(): void {
        this.lpmPrinter.transportMode$
            .pipe(takeUntil(this.destroy$))
            .subscribe((mode) => {
                this.isDesktop = mode !== 'browser-fallback';
            });

        this.lpmPrinter.state$
            .pipe(takeUntil(this.destroy$))
            .subscribe((state) => {
                this.state = state;
            });

        this.lpmPrinter.loading$
            .pipe(takeUntil(this.destroy$))
            .subscribe((loading) => {
                this.isLoading = loading;
            });

        this.lpmPrinter.error$
            .pipe(takeUntil(this.destroy$))
            .subscribe((error) => {
                this.error = error;
            });

        void this.lpmPrinter.refreshState(false);
    }

    ngOnDestroy(): void {
        this.destroy$.next();
        this.destroy$.complete();
    }

    close(): void {
        this.dialogRef.close();
    }

    refresh(): void {
        this.feedback = null;
        void this.lpmPrinter.refreshState(true);
    }

    resetOverrides(): void {
        this.feedback = null;
        void this.lpmPrinter.resetOverrides();
    }

    openServerSetup(): void {
        void this.lpmPrinter.openDesktopServerSetup();
    }

    onOverrideChange(format: PrintFormat, value: string): void {
        this.feedback = null;
        void this.lpmPrinter.setOverride(format, value ? value : null);
    }

    async onTestPrint(format: PrintFormat): Promise<void> {
        this.testingFormat = format;
        this.feedback = null;
        try {
            const res = await this.lpmPrinter.printTestPage(format);
            if (res.success) {
                this.feedback = {
                    type: 'ok',
                    text: `Test ${format} envoyé silencieusement sur « ${res.printerUsed} » (${res.durationMs || 0} ms).`
                };
            } else {
                this.feedback = {
                    type: 'err',
                    text: res.errorMessage || 'Échec de l\'impression de la page de test.'
                };
            }
        } finally {
            this.testingFormat = null;
        }
    }

    getResolution(format: PrintFormat): FormatResolution | null {
        return this.state ? this.state.resolved[format] : null;
    }

    getManualValue(format: PrintFormat): string {
        if (!this.state || !this.state.overrides) {
            return '';
        }
        return this.state.overrides[format] || '';
    }

    getAutoOptionLabel(format: PrintFormat): string {
        const res = this.getResolution(format);
        if (res && res.source !== 'manual' && res.printer) {
            return `Automatique (${res.printer.displayName})`;
        }
        return 'Automatique (Auto)';
    }

    formatPrinterOption(printer: DetectedPrinter): string {
        const tags: string[] = [];
        if (printer.detectedCategory !== 'UNKNOWN') {
            tags.push(printer.detectedCategory);
        }
        if (printer.paperSizeMm) {
            tags.push(`${printer.paperSizeMm.widthMm}×${printer.paperSizeMm.heightMm}mm`);
        }
        if (printer.isVirtual) {
            tags.push('Virtuelle');
        }
        if (printer.isOffline) {
            tags.push('Hors-ligne');
        }
        return tags.length > 0 ? `${printer.displayName} [${tags.join(' · ')}]` : printer.displayName;
    }

    getSourceBadge(source: PrinterSelectionSource): { text: string; cssClass: string } {
        switch (source) {
            case 'manual':
                return { text: 'Forcée sur ce poste', cssClass: 'badge-manual' };
            case 'auto':
                return { text: 'Auto-détectée', cssClass: 'badge-auto' };
            case 'default_fallback':
                return { text: 'Défaut Windows', cssClass: 'badge-fallback' };
            default:
                return { text: 'Non détectée', cssClass: 'badge-none' };
        }
    }
}
