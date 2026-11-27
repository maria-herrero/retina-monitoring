param(
    [string]$PagesUrl,
    [switch]$LocalOnly,
    [switch]$InstallDependencies,
    [switch]$OpenBrowser
)

$ErrorActionPreference = 'Stop'
$repoRoot = $PSScriptRoot
$backendRoot = Join-Path $repoRoot 'backend'
$runtimeDir = Join-Path $backendRoot '.runtime'
$venvDir = Join-Path $backendRoot '.venv'
$venvPython = Join-Path $venvDir 'Scripts\python.exe'
$modelPath = Join-Path $repoRoot 'ResNet50.h5'
$segmenterPath = Join-Path $repoRoot 'ALL_Adam_categorical_crossentropy_4_cblocks2upblocks-33.h5'
$vesselCheckpointPrefix = Join-Path $repoRoot 'ckpt-2'
$statePath = Join-Path $runtimeDir 'processes.json'
$started = [System.Collections.Generic.List[object]]::new()

function Test-LoopbackPortFree([int]$port) {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $port)
    try {
        $listener.Start()
        return $true
    } catch {
        return $false
    } finally {
        $listener.Stop()
    }
}

function Get-PreferredOrFreeLoopbackPort([int]$preferredPort) {
    if ($preferredPort -gt 0 -and (Test-LoopbackPortFree $preferredPort)) {
        return $preferredPort
    }
    return Get-FreeLoopbackPort
}

function Get-FreeLoopbackPort {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    try {
        $listener.Start()
        return [int]$listener.LocalEndpoint.Port
    } finally {
        $listener.Stop()
    }
}

function Stop-StartedProcess($processInfo) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $($processInfo.Id)" -ErrorAction SilentlyContinue
    if ($proc -and $proc.Name -eq $processInfo.Name -and $proc.CommandLine -like "*$($processInfo.Match)*") {
        Stop-Process -Id $processInfo.Id -Force -ErrorAction SilentlyContinue
    }
}

function Stop-PreviousSession($path) {
    if (-not (Test-Path -LiteralPath $path)) { return }
    try {
        $previous = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
        foreach ($item in $previous) {
            Stop-StartedProcess $item
        }
        Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 300
    } catch { }
}

try {
    Stop-PreviousSession $statePath
    if (-not $LocalOnly -and -not $PagesUrl) {
        throw 'Indica -PagesUrl para el túnel o usa -LocalOnly para probar solo en este equipo.'
    }
    if (-not (Test-Path -LiteralPath $modelPath)) {
        throw "No encuentro ResNet50.h5 en la raíz: $modelPath"
    }
    if (-not (Test-Path -LiteralPath $segmenterPath)) {
        throw "No encuentro el modelo U-Net de lesiones en la raíz: $segmenterPath"
    }
    if (-not (Test-Path -LiteralPath "$vesselCheckpointPrefix.index") -or -not (Test-Path -LiteralPath "$vesselCheckpointPrefix.data-00000-of-00001")) {
        throw "No encuentro el checkpoint vascular ckpt-2 (.index y .data) en la raíz: $repoRoot"
    }

    $pageOrigin = $null
    if (-not $LocalOnly) {
        $page = [Uri]$PagesUrl
        if ($page.Scheme -notin @('https', 'http')) { throw 'PagesUrl debe empezar por https:// o http://' }
        $pageOrigin = $page.GetLeftPart([System.UriPartial]::Authority)
    }

    if (-not (Test-Path -LiteralPath $venvPython)) {
        $pythonExe = $null
        $pythonCmd = Get-Command python -ErrorAction SilentlyContinue
        if ($pythonCmd) {
            $candidatePython = $pythonCmd.Source
            $version = & $candidatePython -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')"
            if ($version.Trim() -in @('3.10','3.11')) { $pythonExe = $candidatePython }
        }
        if (-not $pythonExe) {
            $launcher = Get-Command py -ErrorAction SilentlyContinue
            if ($launcher) {
                foreach ($minor in @('3.11','3.10')) {
                    $candidate = & $launcher.Source "-$minor" -c "import sys; print(sys.executable)" 2>$null
                    if ($LASTEXITCODE -eq 0 -and $candidate) { $pythonExe = ($candidate | Select-Object -First 1).Trim(); break }
                }
            }
        }
        if (-not $pythonExe) { throw 'Instala Python 3.10 o 3.11 x64 y vuelve a ejecutar el script.' }
        & $pythonExe -m venv $venvDir
        if ($LASTEXITCODE -ne 0) { throw 'No se pudo crear el entorno virtual backend/.venv.' }
    }

    if (-not $LocalOnly) {
        $cloudflared = Get-Command cloudflared -ErrorAction SilentlyContinue
        if (-not $cloudflared) {
            $localCloudflared = Join-Path $repoRoot 'tools\cloudflared.exe'
            if (Test-Path -LiteralPath $localCloudflared) { $cloudflaredPath = $localCloudflared }
            else { throw 'No encuentro cloudflared. Instálalo desde la página oficial de Cloudflare y vuelve a ejecutar.' }
        } else { $cloudflaredPath = $cloudflared.Source }
    }

    New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
    $checkLog = Join-Path $runtimeDir 'dependency-check.log'
    $checkErrorLog = Join-Path $runtimeDir 'dependency-check-error.log'
    $checkCode = "import importlib.util,sys; names=('fastapi','uvicorn','tensorflow','PIL','numpy','huggingface_hub','scipy','skimage'); missing=[name for name in names if importlib.util.find_spec(name) is None]; print('Missing: ' + ', '.join(missing)); sys.exit(bool(missing))"
    $checkProcess = Start-Process -FilePath $venvPython -ArgumentList @('-c', ('"{0}"' -f $checkCode)) -WorkingDirectory $backendRoot -NoNewWindow -PassThru -Wait -RedirectStandardOutput $checkLog -RedirectStandardError $checkErrorLog
    if ($checkProcess.ExitCode -ne 0) {
        if (-not $InstallDependencies) {
            throw 'Faltan dependencias. Repite con -InstallDependencies (descarga TensorFlow, aprox. 200 MB).'
        }
        $requirementsPath = Join-Path $backendRoot 'requirements.txt'
        $pipLog = Join-Path $runtimeDir 'pip-install.log'
        $pipErrorLog = Join-Path $runtimeDir 'pip-install-error.log'
        $pipProcess = Start-Process -FilePath $venvPython -ArgumentList @('-m','pip','install','-r',('"{0}"' -f $requirementsPath)) -WorkingDirectory $backendRoot -NoNewWindow -PassThru -Wait -RedirectStandardOutput $pipLog -RedirectStandardError $pipErrorLog
        if ($pipProcess.ExitCode -ne 0) { throw "Falló la instalación de dependencias. Revisa $pipLog y $pipErrorLog." }
    }

    $apiPort = Get-PreferredOrFreeLoopbackPort 8000
    $webPort = if ($LocalOnly) { Get-PreferredOrFreeLoopbackPort 5500 } else { 5500 }
    $localApiConfigPath = Join-Path $runtimeDir 'local-api.json'
    [pscustomobject]@{
        api_url    = "http://127.0.0.1:$apiPort"
        web_url    = if ($LocalOnly) { "http://127.0.0.1:$webPort" } else { $null }
        tunnel_url = $null
        updated_at = (Get-Date).ToString('o')
    } | ConvertTo-Json | Set-Content -LiteralPath $localApiConfigPath -Encoding UTF8
    $env:RETINA_MODEL_PATH = $modelPath
    $env:RETINA_SEGMENTER_PATH = $segmenterPath
    $env:RETINA_VESSEL_CHECKPOINT_PREFIX = $vesselCheckpointPrefix
    $env:RETINA_ALLOWED_ORIGINS = if ($LocalOnly) {
        "http://127.0.0.1:$webPort,http://localhost:$webPort"
    } else {
        "$pageOrigin,http://127.0.0.1:$webPort,http://localhost:$webPort"
    }

    $apiLog = Join-Path $runtimeDir 'api.log'
    $apiErrorLog = Join-Path $runtimeDir 'api-error.log'
    $apiProcess = Start-Process -FilePath $venvPython -ArgumentList @('-m','uvicorn','app.main:app','--host','127.0.0.1','--port',"$apiPort") -WorkingDirectory $backendRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput $apiLog -RedirectStandardError $apiErrorLog
    $started.Add([pscustomobject]@{ Id=$apiProcess.Id; Name='python.exe'; Match='uvicorn app.main:app' })

    $webProcess = $null
    if ($LocalOnly) {
        $webLog = Join-Path $runtimeDir 'web.log'
        $webErrorLog = Join-Path $runtimeDir 'web-error.log'
        $webProcess = Start-Process -FilePath $venvPython -ArgumentList @('-m','http.server',"$webPort",'--bind','127.0.0.1') -WorkingDirectory $repoRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput $webLog -RedirectStandardError $webErrorLog
        $started.Add([pscustomobject]@{ Id=$webProcess.Id; Name='python.exe'; Match="http.server $webPort --bind 127.0.0.1" })
    }

    $modelReady = $false
    for ($attempt = 0; $attempt -lt 180; $attempt++) {
        Start-Sleep -Seconds 2
        try {
            $health = Invoke-RestMethod -Uri "http://127.0.0.1:$apiPort/api/health" -TimeoutSec 3
            if ($health.model_loaded -and $health.segmenter_loaded -and $health.vessel_model_loaded) { $modelReady = $true; break }
        } catch { }
        if ($apiProcess.HasExited) { throw "FastAPI terminó al iniciar. Revisa $apiLog y $apiErrorLog" }
    }
    if (-not $modelReady) { throw "Los modelos ResNet50/U-Net/vasos no terminaron de cargar. Revisa $apiLog y $apiErrorLog" }

    if ($LocalOnly) {
        $webReady = $false
        for ($attempt = 0; $attempt -lt 20; $attempt++) {
            Start-Sleep -Milliseconds 500
            try {
                $response = Invoke-WebRequest -Uri "http://127.0.0.1:$webPort" -TimeoutSec 2 -UseBasicParsing
                if ($response.StatusCode -eq 200 -and $response.Content -match '<html') { $webReady = $true; break }
            } catch { }
        }
        if (-not $webReady) { throw "El servidor web local no arrancó. Revisa $(Join-Path $runtimeDir 'web-error.log')" }
        $started | ConvertTo-Json | Set-Content -LiteralPath $statePath -Encoding UTF8
        [pscustomobject]@{
            api_url    = "http://127.0.0.1:$apiPort"
            web_url    = if ($PagesUrl) { $PagesUrl } else { $null }
            tunnel_url = $tunnelUrl
            updated_at = (Get-Date).ToString('o')
        } | ConvertTo-Json | Set-Content -LiteralPath $localApiConfigPath -Encoding UTF8
        Write-Host ''
        Write-Host 'RetinaLab está listo solo en este equipo.' -ForegroundColor Green
        $localPage = "http://127.0.0.1:$webPort/?api=$([Uri]::EscapeDataString("http://127.0.0.1:$apiPort"))"
        Write-Host "Web:    $localPage"
        Write-Host "API:    http://127.0.0.1:$apiPort"
        Write-Host "Estado: http://127.0.0.1:$apiPort/api/health"
        Write-Host "Logs:   $runtimeDir"
        Write-Host 'Para apagar web y API, ejecuta .\Stop-Demo.ps1'
        if ($OpenBrowser) { Start-Process $localPage }
    } else {
        $tunnelLog = Join-Path $runtimeDir 'cloudflared.log'
        $tunnelErrorLog = Join-Path $runtimeDir 'cloudflared-error.log'
        $tunnelProcess = Start-Process -FilePath $cloudflaredPath -ArgumentList @('tunnel','--protocol','http2','--url',"http://127.0.0.1:$apiPort") -WorkingDirectory $repoRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput $tunnelLog -RedirectStandardError $tunnelErrorLog
        $started.Add([pscustomobject]@{ Id=$tunnelProcess.Id; Name='cloudflared.exe'; Match="tunnel --protocol http2 --url http://127.0.0.1:$apiPort" })

        $tunnelUrl = $null
        for ($attempt = 0; $attempt -lt 30; $attempt++) {
            Start-Sleep -Seconds 1
            $availableLogs = @($tunnelLog,$tunnelErrorLog) | Where-Object { Test-Path -LiteralPath $_ }
            if ($availableLogs.Count -gt 0) {
                $match = Select-String -Path $availableLogs -Pattern 'https://(?!api\.)[a-z0-9-]+\.trycloudflare\.com' -AllMatches | Select-Object -First 1
                if ($match) { $tunnelUrl = $match.Matches[0].Value; break }
            }
            if ($tunnelProcess.HasExited) { throw "Cloudflare Tunnel terminó. Revisa $tunnelLog y $tunnelErrorLog" }
        }
        if (-not $tunnelUrl) { throw "No pude leer la URL temporal. Revisa $tunnelLog y $tunnelErrorLog" }

        $started | ConvertTo-Json | Set-Content -LiteralPath $statePath -Encoding UTF8
        [pscustomobject]@{
            api_url    = "http://127.0.0.1:$apiPort"
            web_url    = if ($PagesUrl) { $PagesUrl } else { $null }
            tunnel_url = $tunnelUrl
            updated_at = (Get-Date).ToString('o')
        } | ConvertTo-Json | Set-Content -LiteralPath $localApiConfigPath -Encoding UTF8
        $query = [Uri]::EscapeDataString($tunnelUrl)
        $pageBuilder = [UriBuilder]$page
        $existingQuery = $page.Query.TrimStart('?')
        $pageBuilder.Query = if ($existingQuery) { "$existingQuery&api=$query" } else { "api=$query" }
        Write-Host ''
        Write-Host 'RetinaLab está conectado.' -ForegroundColor Green
        Write-Host "API:        $tunnelUrl"
        Write-Host "GitHub Page: $($pageBuilder.Uri.AbsoluteUri)" -ForegroundColor Cyan
        Write-Host "Logs:       $runtimeDir"
        Write-Host 'Para apagar API y túnel, ejecuta .\Stop-Demo.ps1'
        Write-Host 'Usa solo imágenes de prueba: la URL del túnel es pública mientras esté activa.' -ForegroundColor Yellow
        if ($OpenBrowser) { Start-Process $pageBuilder.Uri.AbsoluteUri }
    }
} catch {
    foreach ($processInfo in $started) { Stop-StartedProcess $processInfo }
    throw
}
