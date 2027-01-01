# Installe LogaPrint, imprime des tickets dans un fichier PDF, puis réinstalle par-dessus.
# Prévu pour un Windows jetable (GitHub Actions) : crée une imprimante et modifie les réglages.
$ErrorActionPreference = 'Stop'
$agent = 'http://127.0.0.1:17022'
$printer = 'POS-80 Test'
$output = 'C:\logaprint-test\ticket.pdf'
$logFile = Join-Path $env:ProgramData 'LogaPrint\logs\logaprint.log'
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$installer = Resolve-Path "release/LogaPrint-Setup-$version.exe"

function Report([string]$title, [string]$message) { Write-Host "::notice title=$title::$message" }

function Install-LogaPrint {
  $process = Start-Process $installer -ArgumentList '/S' -Wait -PassThru
  if ($process.ExitCode -ne 0) { throw "Installation : code $($process.ExitCode)" }
  $exe = Join-Path $env:ProgramFiles 'LogaPrint\LogaPrint.exe'
  if (-not (Test-Path $exe)) { throw "LogaPrint.exe introuvable : $exe" }
  Start-Process $exe -ArgumentList '--background'
  for ($i = 0; $i -lt 60; $i++) {
    try {
      $health = Invoke-RestMethod "$agent/health" -TimeoutSec 2
      if ($health.version -eq $version) { return }
    } catch { }
    Start-Sleep -Milliseconds 500
  }
  throw "LogaPrint $version ne répond pas après l'installation."
}

function New-Receipt([int]$lines) {
  $rows = (1..$lines | ForEach-Object { "<tr><td>PRODUIT $_</td><td>1 250 F</td></tr>" }) -join ''
  "<!doctype html><html><head><meta charset=`"utf-8`"><style>body{font:14px Arial;margin:0;width:71mm}table{width:100%}</style></head><body><b>Pharmacie</b><table>$rows</table><p>Merci</p></body></html>"
}

function Send-Receipt([string[]]$pages) {
  Remove-Item $output -ErrorAction SilentlyContinue
  $body = @{
    format = 'THERMAL_80'; html = ''; htmlPages = @($pages)
    options = @{ paperWidthMm = 71; thermalBottomFeedMm = 2 }
  } | ConvertTo-Json -Depth 5
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $result = Invoke-RestMethod "$agent/api/v1/print/html" -Method Post -ContentType 'application/json; charset=utf-8' `
    -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 60 -SkipHttpErrorCheck
  $elapsed = $watch.ElapsedMilliseconds
  if (-not $result.success) { throw "Impression refusée : $($result.errorCode) $($result.errorMessage)" }
  if ($result.engine -ne 'sumatrapdf') { throw "Moteur inattendu : $($result.engine)" }
  for ($i = 0; $i -lt 40; $i++) {
    if ((Test-Path $output) -and (Get-Item $output).Length -gt 500) { return $elapsed }
    Start-Sleep -Milliseconds 250
  }
  throw 'LogaPrint annonce un succès, mais Windows n''a produit aucun document.'
}

try {
  New-Item (Split-Path $output) -ItemType Directory -Force | Out-Null
  Add-PrinterPort -Name $output
  Add-Printer -Name $printer -DriverName 'Microsoft Print To PDF' -PortName $output

  Install-LogaPrint
  $state = Invoke-RestMethod "$agent/api/v1/overrides" -Method Put -ContentType 'application/json' `
    -Body (@{ format = 'THERMAL_80'; printerName = $printer } | ConvertTo-Json)
  if (-not $state.pdfEngineReady) { throw 'SumatraPDF absent de l''installation.' }
  $known = $state.printers | Where-Object name -eq $printer
  Report 'Imprimante' "driver=$($known.driverName) prête=$(-not $known.isOffline)"

  Report 'Premier ticket' "$(Send-Receipt @(New-Receipt 5)) ms"
  Report 'Vente avec assurance (2 tickets)' "$(Send-Receipt @((New-Receipt 8), (New-Receipt 4))) ms"
  $times = 1..25 | ForEach-Object { Send-Receipt @(New-Receipt (1 + $_ % 20)) } | Sort-Object
  Report '25 ventes' "médiane=$($times[12]) ms, maximum=$($times[24]) ms"

  Start-Sleep -Seconds 35
  $wake = Invoke-RestMethod "$agent/api/v1/print/prepare" -Method Post -ContentType 'application/json' -Body '{}'
  Start-Sleep -Seconds 3
  Report 'Réveil puis ticket' "réveil=$($wake.status), ticket=$(Send-Receipt @(New-Receipt 5)) ms"

  # Comme demain en pharmacie : installation par-dessus un LogaPrint ouvert, réglages conservés
  Install-LogaPrint
  $state = Invoke-RestMethod "$agent/api/v1/state"
  if ($state.overrides.THERMAL_80 -ne $printer) { throw 'Réglages imprimante perdus après réinstallation.' }
  Report 'Après réinstallation' "réglages conservés, ticket=$(Send-Receipt @(New-Receipt 5)) ms"
} catch {
  Write-Host "::error title=Test Windows::$($_.Exception.Message) (ligne $($_.InvocationInfo.ScriptLineNumber))"
  throw
} finally {
  if (Test-Path $logFile) {
    $lines = Get-Content $logFile -Encoding utf8
    $lines | Write-Host
    $lines | Where-Object { $_ -match 'WARN|ERROR|Réveil' } | Select-Object -Last 3 | ForEach-Object { Report 'Journal' $_ }
    $lines | Where-Object { $_ -match 'Impression réussie' } | Select-Object -First 1 | ForEach-Object { Report 'Journal 1er ticket' $_ }
  } else {
    Write-Host "::warning::Journal introuvable : $logFile"
  }
}
