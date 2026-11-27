$ErrorActionPreference = 'Stop'
$statePath = Join-Path $PSScriptRoot 'backend\.runtime\processes.json'
if (-not (Test-Path -LiteralPath $statePath)) {
    Write-Host 'No hay una sesión RetinaLab activa guardada.'
    exit 0
}
$processes = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
foreach ($item in $processes) {
    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $($item.Id)" -ErrorAction SilentlyContinue
    if ($process -and $process.Name -eq $item.Name -and $process.CommandLine -like "*$($item.Match)*") {
        Stop-Process -Id $item.Id -Force
        Write-Host "Detenido: $($item.Name) (PID $($item.Id))"
    }
}
Remove-Item -LiteralPath $statePath -Force
