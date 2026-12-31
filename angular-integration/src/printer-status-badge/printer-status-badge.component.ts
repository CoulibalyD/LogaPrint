import { Component, OnDestroy, OnInit } from '@angular/core';
import { MatDialog } from '@angular/material/dialog';
import { Subject } from 'rxjs';
import { takeUntil } from 'rxjs/operators';
import { LpmPrinterService } from '../lpm-printer.service';
import { PrinterSettingsDialogComponent } from '../printer-settings-dialog/printer-settings-dialog.component';
import { WorkstationPrinterState } from '../types';

/**
 * Pastille compacte de statut imprimantes à placer dans la barre de navigation (toolbar).
 * Indique si l'impression silencieuse Electron est active et ouvre la modale de configuration du poste.
 */
@Component({
    selector: 'lpm-printer-status-badge',
    templateUrl: './printer-status-badge.component.html',
    styleUrls: ['./printer-status-badge.component.scss']
})
export class PrinterStatusBadgeComponent implements OnInit, OnDestroy {
    isDesktop = false;
    state: WorkstationPrinterState | null = null;

    private readonly destroy$ = new Subject<void>();

    constructor(
        private readonly lpmPrinter: LpmPrinterService,
        private readonly dialog: MatDialog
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

        if (!this.state) {
            void this.lpmPrinter.refreshState(false);
        }
    }

    ngOnDestroy(): void {
        this.destroy$.next();
        this.destroy$.complete();
    }

    get dotClass(): string {
        if (!this.isDesktop) {
            return 'dot-browser';
        }
        if (this.hasAnyWarning) {
            return 'dot-warn';
        }
        if (this.a4Ready || this.thermalReady) {
            return 'dot-ok';
        }
        return 'dot-err';
    }

    get label(): string {
        if (!this.isDesktop) {
            return 'Impression navigateur';
        }
        if (this.thermalReady && this.a4Ready) {
            return 'Imprimantes OK';
        }
        if (this.a4Ready) {
            return 'A4 OK';
        }
        if (this.thermalReady) {
            return 'Thermique OK';
        }
        return 'Aucune imprimante';
    }

    get tooltipText(): string {
        if (!this.isDesktop) {
            return 'Mode navigateur standard (window.print). Cliquez pour plus d\'infos.';
        }
        const a4 = this.state?.resolved.A4.printerName || 'non détectée';
        const thermal = this.state?.resolved.THERMAL_80.printerName || 'non détectée';
        return `Configurer les imprimantes du poste (A4 : ${a4} · Thermique : ${thermal})`;
    }

    openSettings(): void {
        this.dialog.open(PrinterSettingsDialogComponent, {
            hasBackdrop: true,
            width: '700px',
            maxWidth: '95vw',
            maxHeight: '90vh'
        });
    }

    private get thermalReady(): boolean {
        return Boolean(this.state && this.state.resolved.THERMAL_80.printerName);
    }

    private get a4Ready(): boolean {
        return Boolean(this.state && this.state.resolved.A4.printerName);
    }

    private get hasAnyWarning(): boolean {
        return Boolean(
            this.state &&
                (this.state.resolved.THERMAL_80.warning ||
                    this.state.resolved.A4.warning ||
                    this.state.resolved.LABEL_ROLL.warning)
        );
    }
}
