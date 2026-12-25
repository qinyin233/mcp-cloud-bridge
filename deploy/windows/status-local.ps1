$projectRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$dataDir = Join-Path $projectRoot 'data'
. (Join-Path $PSScriptRoot 'instance.ps1')
$bridgeProcessId = $null
foreach ($name in @('bridge', 'cloudflared')) {
  try {
    $instance = Get-BridgeInstance $name
    if ($instance) {
      if ($name -eq 'bridge') { $bridgeProcessId = $instance.Id }
      Write-Host "$name RUNNING (PID $($instance.Id))"
    } else {
      Write-Host "$name STOPPED"
    }
  } catch {
    Write-Host "$name UNVERIFIED. Check instance identity."
  }
}

try {
  if (-not $bridgeProcessId) { throw 'No running bridge' }
  $cfgPath = if ($env:DOT_BRIDGE_CONFIG) { $env:DOT_BRIDGE_CONFIG } else { Join-Path $projectRoot 'config.json' }
  $cfg = Get-Content -Raw -LiteralPath $cfgPath -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
  $port = [int](@($env:DOT_BRIDGE_PORT, $env:DOT_BRIDGE_LOCAL_PORT, $cfg.localPort, $cfg.port, 18765) |
    Where-Object { $_ } | Select-Object -First 1)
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
