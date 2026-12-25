import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const windows = process.platform === 'win32';

// Only paths go to PowerShell. Restrict empty staging files before writing credentials.
// On Windows, the DACL follows a same-directory rename.
function windowsAccess(files, secure = false) {
  if (!files.length) return [];
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    $sid = [System.Security.Principal.SecurityIdentifier]
    $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $allowed = @($user.Value, 'S-1-5-18', 'S-1-5-32-544')
    $items = ConvertFrom-Json -InputObject $env:BRIDGE_FILE_LIST
    $index = 0
    foreach ($file in $items) {
      $acl = [System.IO.File]::GetAccessControl($file)
      if ($acl.GetOwner($sid).Value -notin @($user.Value, 'S-1-5-32-544')) { throw 'Unexpected settings owner' }
      if ($env:BRIDGE_PRIVATE_STAGE -eq 'yes') {
        $acl = [System.Security.AccessControl.FileSecurity]::new()
        $acl.SetAccessRuleProtection($true, $false)
        foreach ($id in $allowed) {
          $identity = [System.Security.Principal.SecurityIdentifier]::new($id)
          $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($identity, 'FullControl', 'Allow')
          $acl.AddAccessRule($rule)
        }
        [System.IO.File]::SetAccessControl($file, $acl)
        $acl = [System.IO.File]::GetAccessControl($file)
      }
      $extra = $acl.GetAccessRules($true, $true, $sid) | Where-Object {
        $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $allowed
      }
      if ($extra -or !$acl.AreAccessRulesProtected) { Write-Output $index }
      $index++
    }`;
  const shell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const output = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, BRIDGE_FILE_LIST: JSON.stringify(files), BRIDGE_PRIVATE_STAGE: secure ? 'yes' : 'no' },
    windowsHide: true, timeout: 30000, encoding: 'utf8',
  });
  return output.trim() ? output.trim().split(/\s+/).map(Number) : [];
}

function inspect(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || (!windows && stat.uid !== process.getuid()))
    throw Error('Expected an owned, regular settings file with no links: ' + file);
  return stat;
}

export function readSettings(file) {
  inspect(file);
  return fs.readFileSync(file, 'utf8');
}

export function pendingSettings(entries) {
  const paths = entries.filter(entry => entry.before !== null).map(entry => entry.file);
  const insecure = new Set(windows ? windowsAccess(paths).map(i => paths[i]) : []);
  return entries.filter(({ file, before, after }) => {
    if (before === null) return true;
    const stat = inspect(file);
    return before !== after || (windows ? insecure.has(file) : (stat.mode & 0o7777) !== 0o600);
  });
}

function stage(entries) {
  const prepared = [];
  try {
    for (const change of entries) {
      const { file, before } = change;
      if (before === null) fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      else if (readSettings(file) !== before) throw Error('Settings changed during setup');
      const temp = path.join(path.dirname(file), '.bridge-' + randomUUID() + '.tmp');
      fs.closeSync(fs.openSync(temp, 'wx', 0o600));
      prepared.push({ ...change, temp });
    }
    if (windows && windowsAccess(prepared.map(x => x.temp), true).length)
      throw Error('Unable to secure staged settings');
    for (const {temp, after} of prepared) {
      const fd = fs.openSync(temp, fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        if (!windows) fs.fchmodSync(fd, 0o600);
        fs.writeFileSync(fd, after, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      if (readSettings(temp) !== after) throw Error('Staging verification failed');
    }
    return prepared;
  } catch (error) {
    for (const { temp } of prepared) fs.rmSync(temp, { force: true });
    throw error;
  }
}

// Stage every write before replacing any settings. Never roll back over another editor's changes.
export function applySettings(entries) {
  const changes = pendingSettings(entries);
  if (!changes.length) return 0;
  const prepared = stage(changes);
  const written = [];
  try {
    for (const entry of prepared) {
      if (entry.before === null) {
        // Publish with the staged permissions, without replacing a concurrent creation.
        fs.linkSync(entry.temp, entry.file);
        fs.unlinkSync(entry.temp);
      } else {
        if (readSettings(entry.file) !== entry.before) throw Error('Settings changed before replacement');
        fs.renameSync(entry.temp, entry.file);
      }
      written.push(entry);
      if (readSettings(entry.file) !== entry.after) throw Error('Settings verification failed');
    }
    if (pendingSettings(written.map(e => ({ ...e, before: e.after }))).length)
      throw Error('Final settings permissions verification failed');
    return written.length;
  } catch (error) {
    const failures = [error];
    for (const {file, before, after} of written.reverse()) {
      try {
        if (before === null) {
          if (readSettings(file) !== after) throw Error('Settings changed during rollback');
          fs.unlinkSync(file);
          continue;
        }
        const [rollback] = stage([{file, before: after, after: before}]);
        try {
          if (readSettings(file) !== after) throw Error('Settings changed during rollback');
          fs.renameSync(rollback.temp, file);
          if (readSettings(file) !== before) throw Error('Rollback verification failed');
        } finally {
          fs.rmSync(rollback.temp, { force: true });
        }
      } catch (e) { failures.push(e); }
    }
    if (failures.length > 1) throw new AggregateError(failures, 'Rollback incomplete. Check settings before restarting.');
    throw error;
  } finally {
    for (const { temp } of prepared) fs.rmSync(temp, { force: true });
  }
}
