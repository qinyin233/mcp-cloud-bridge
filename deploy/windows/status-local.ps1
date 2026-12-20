$projectRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$dataDir = Join-Path $projectRoot 'data'
$bridgeProcessId = $null

foreach ($name in @('bridge', 'cloudflared')) {
  $pidFile = Join-Path $dataDir "$name.pid"
  if (Test-Path $pidFile) {
    $pidVal = (Get-Content $pidFile | Select-Object -First 1)
    $proc = if ($pidVal -match '^\d+$') { Get-Process -Id ([int]$pidVal) -ErrorAction SilentlyContinue } else { $null }
    if ($proc) {
      if ($name -eq 'bridge' -and $proc.ProcessName -eq 'node') { $bridgeProcessId = $proc.Id }
      Write-Host "${name}: RUNNING (PID $pidVal)"
    } else {
      Write-Host "${name}: STOPPED (stale pid $pidVal)"
    }
  } else {
    Write-Host "${name}: STOPPED"
  }
}

try {
  if (-not $bridgeProcessId) { throw 'No running bridge' }
  $cfg = Get-Content -Raw -LiteralPath (Join-Path $projectRoot 'config.json') | ConvertFrom-Json
  $port = [int]$cfg.localPort
  # Do not forward a real MCP credential to a stale PID or an unrelated listener.
  $listener = Get-NetTCPConnection -State Listen -LocalAddress '127.0.0.1' -LocalPort $port -ErrorAction Stop
  $node = Get-CimInstance Win32_Process -Filter "ProcessId = $bridgeProcessId" -ErrorAction Stop
  if ($listener.OwningProcess -ne $bridgeProcessId -or $node.CommandLine -notmatch 'src[/\\]server\.mjs\b') {
    throw 'Wrong listener'
  }
  $token = ($cfg.localTokens.PSObject.Properties | Select-Object -First 1).Value
  if ($token -notmatch '^[0-9a-f]{64}$') { throw 'No client token' }
  Add-Type -AssemblyName System.Net.Http
  $http = [System.Net.Http.HttpClientHandler]::new()
  $http.UseProxy = $false
  $http.AllowAutoRedirect = $false
  $client = [System.Net.Http.HttpClient]::new($http)
  try {
    $client.Timeout = [TimeSpan]::FromSeconds(3)
    $client.DefaultRequestHeaders.Authorization = [System.Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $token)
    $h = $client.GetStringAsync("http://127.0.0.1:$port/health").GetAwaiter().GetResult() | ConvertFrom-Json
  } finally {
    $client.Dispose()
  }
  Write-Host "Local bridge health: $($h | ConvertTo-Json -Compress)"
} catch {
  Write-Host "Local bridge health: UNREACHABLE"
}
