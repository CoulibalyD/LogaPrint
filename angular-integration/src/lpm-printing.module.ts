import { NgModule } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { FlexLayoutModule } from '@angular/flex-layout';
import { MatButtonModule } from '@angular/material/button';
import { MatDialogModule } from '@angular/material/dialog';
import { MatIconModule } from '@angular/material/icon';
import { MatSnackBarModule } from '@angular/material/snack-bar';
import { MatTooltipModule } from '@angular/material/tooltip';
import { PrinterSettingsDialogComponent } from './printer-settings-dialog/printer-settings-dialog.component';
import { PrinterStatusBadgeComponent } from './printer-status-badge/printer-status-badge.component';

@NgModule({
    declarations: [
        PrinterStatusBadgeComponent,
        PrinterSettingsDialogComponent
    ],
    imports: [
        CommonModule,
        FormsModule,
        FlexLayoutModule,
        MatButtonModule,
        MatDialogModule,
        MatIconModule,
        MatSnackBarModule,
        MatTooltipModule
    ],
    exports: [
        PrinterStatusBadgeComponent,
        PrinterSettingsDialogComponent
    ],
    entryComponents: [
        PrinterSettingsDialogComponent
    ]
})
export class LpmPrintingModule {
}
