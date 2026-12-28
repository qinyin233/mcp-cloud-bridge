# A PID alone is never proof of ownership. Refuse legacy records for live processes.
function Test-BridgeInstance {
  param($Process, $Record, [string]$Name)
  $entry = if ($Name -eq 'bridge') { Join-Path $projectRoot 'src\server.mjs' } else { Join-Path $projectRoot 'cloudflared\config.yml' }
  $image = if ($Name -eq 'bridge') { 'node.exe' } else { 'cloudflared.exe' }
  $idNumber = $Process.Id
  $live = Get-CimInstance Win32_Process -Filter "ProcessId = $idNumber" -ErrorAction Stop
  $token = '(?i)(?:^|\s)(?:"' + [regex]::Escape($entry) + '"|' + [regex]::Escape($entry) + ')(?=\s|$)'
  if ($Process.HasExited -or !$live -or !$Process.StartTime -or
      $Record.pid -ne $idNumber -or $Record.entry -ne $entry -or
      $Record.started -notmatch '^[1-9][0-9]{17}$' -or
      [IO.Path]::GetFileName($Record.image) -ne $image) {
    throw "Unverified $Name process record. No stop requested."
  }
  $started = $Process.StartTime.ToUniversalTime().Ticks
  # Windows reuses PIDs. A different, newer executable cannot be our saved
  # process. Treat the record as stale without touching its current owner.
  if ($started -gt [long]$Record.started -and $live.Name -and $live.Name -ne $image) {
    Write-Verbose "Ignoring stale $Name PID $idNumber, now used by $($live.Name)."
    return $false
  }
  if ($Process.Path -ne $Record.image -or $started.ToString() -ne $Record.started -or
      $live.Name -ne $image -or $live.ExecutablePath -ne $Record.image -or $live.CommandLine -notmatch $token) {
    throw "Unverified $Name process identity. No stop requested."
  }
  return $true
}

function Get-BridgeInstance {
  param([string]$Name)
  $pidFile = Join-Path $dataDir "$Name.pid"
  $recordFile = Join-Path $dataDir "$Name.instance.json"
  if (!(Test-Path -LiteralPath $pidFile)) { return }
  $number = (Get-Content -Raw -LiteralPath $pidFile -ErrorAction Stop).Trim()
  if ($number -notmatch '^[1-9]\d{0,9}$') { throw "Unverified $Name PID. Check the saved record." }
  $liveProcess = Get-Process -Id ([int]$number) -ErrorAction SilentlyContinue
  if (!$liveProcess) { return }
  if (!(Test-Path -LiteralPath $recordFile)) {
    throw "Unverified $Name process. Check this legacy instance before upgrading."
  }
  $record = Get-Content -Raw -LiteralPath $recordFile -Encoding UTF8 | ConvertFrom-Json
  if (Test-BridgeInstance $liveProcess $record $Name) { return $liveProcess }
}

function Save-BridgeInstance {
  param([string]$Name, $Process, [string]$Entry)
  $record = @{
    image = $Process.Path
    pid = $Process.Id
    started = $Process.StartTime.ToUniversalTime().Ticks.ToString()
    entry = $Entry
  }
  if (!(Test-BridgeInstance $Process $record $Name)) {
    throw "Cannot save stale $Name process identity."
  }
  $record | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $dataDir "$Name.instance.json") -Encoding UTF8
  $Process.Id | Set-Content -LiteralPath (Join-Path $dataDir "$Name.pid") -Encoding ASCII
}

# Protect only this installation's dedicated state directory, never an external DB directory.
function Protect-BridgeDataDirectory {
  $folder = Get-Item -LiteralPath (Join-Path $projectRoot 'data') -Force -ErrorAction Stop
  if (!$folder.PSIsContainer -or ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Expected a real bridge data directory.'
  }
  $sidType = [System.Security.Principal.SecurityIdentifier]
  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $trusted = @($me.Value, 'S-1-5-18', 'S-1-5-32-544')
  $acl = Get-Acl -LiteralPath $folder.FullName
  if ($acl.GetOwner($sidType).Value -notin @($me.Value, 'S-1-5-32-544')) {
    throw 'Unexpected owner of bridge data directory.'
  }
  foreach ($rule in $acl.GetAccessRules($true, $false, $sidType)) {
    if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted) {
      throw 'Review additional explicit access rules on the bridge data directory.'
    }
  }
  if (!$acl.AreAccessRulesProtected) {
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($id in $trusted) {
      $who = [System.Security.Principal.SecurityIdentifier]::new($id)
      $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($who, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
      $acl.SetAccessRule($rule)
    }
    Set-Acl -LiteralPath $folder.FullName -AclObject $acl -ErrorAction Stop
    if (!(Get-Acl -LiteralPath $folder.FullName).AreAccessRulesProtected) {
      throw 'Could not protect bridge data directory.'
    }
  }
  # Existing files can have explicit access rules even in a private directory.
  foreach ($name in 'bridge', 'cloudflared') {
    foreach ($suffix in 'out.log', 'err.log', 'pid', 'instance.json') {
      $file = Join-Path $folder.FullName "$name.$suffix"
      if (!(Test-Path -LiteralPath $file)) { continue }
      $existing = Get-Acl -LiteralPath $file -ErrorAction Stop
      if ($existing.GetOwner($sidType).Value -notin @($me.Value, 'S-1-5-32-544')) {
        throw "Unexpected owner of $name.$suffix."
      }
      foreach ($rule in $existing.GetAccessRules($true, $true, $sidType)) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted) {
          throw "Review additional access rules on $name.$suffix."
        }
      }
    }
  }
}
