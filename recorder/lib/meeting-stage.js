'use strict';

const path = require('node:path');
const { workerData } = require('node:worker_threads');
const { fingerprint, stat } = require('./meeting-lock');
const lookup = require('./system-lookup');
const drive = require('./drive');

// On Windows create the staging parent with a protected, inheritable DACL
// before making any payload. No meeting data is passed to the helper.
const ACL = String.raw`
$dir = $env:CALL_MD_STAGE
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
if (![IO.Directory]::Exists($dir)) {
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($me)
  $acl.SetAccessRuleProtection($true,$false)
  $rule = [Security.AccessControl.FileSystemAccessRule]::new($me,'FullControl',$inherit,'None','Allow')
  $acl.AddAccessRule($rule)
  [void][IO.Directory]::CreateDirectory($dir,$acl)
}
$acl = [IO.Directory]::GetAccessControl($dir)
$rules = $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $me -or
    $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $me -or $rules[0].AccessControlType -ne 'Allow' -or
    $rules[0].InheritanceFlags -ne $inherit -or $rules[0].PropagationFlags -ne 'None') { exit 1 }
`;

// Private folders this launch has checked: path -> identity.
const verified = new Map(workerData?.callmdStages);
const unchecked = new Set(); // asked once and not answered: not asked again in this launch

/**
 * Checks (and first makes) the private staging folder on Windows. Runs before a command, outside
 * every lock. When it can't be checked, saves use the permissions of the calls folder, as every
 * file did up to 2.2.0. Returns whether files are staged privately.
 */
async function prepareStages(root) {
  if (!drive.verdict(root)?.steady) return false; // no stages there
  if (process.platform !== 'win32') return true;
  const dir = path.join(root, '.callmd-writes');
  if (!unchecked.has(dir)) await lookup.once('stage ' + dir, async () => {
    const old = stat(dir) && fingerprint(dir);
    if (old && verified.get(dir) === old) return;
    unchecked.add(dir);
    await lookup.powershell(ACL, { timeout: lookup.FOLDER_MS, env: { SystemRoot: process.env.SystemRoot, CALL_MD_STAGE: dir } });
    const current = fingerprint(dir);
    if (!old || current === old) {
      verified.set(dir, current);
      unchecked.delete(dir);
    }
  });
  return stagesPrivately(root);
}

function stagesPrivately(root) {
  if (process.platform !== 'win32') return true;
  const dir = path.join(root, '.callmd-writes');
  try { return verified.get(dir) === fingerprint(dir); } catch { return false; }
}

/** Where a new stage goes. Never waits. */
function stageRoot(root) {
  return process.platform === 'win32' && stagesPrivately(root) ? path.join(root, '.callmd-writes') : root;
}

/** Everywhere an earlier stage may be. */
function stageRoots(root) {
  const dir = path.join(root, '.callmd-writes');
  return process.platform === 'win32' && stat(dir)?.isDirectory() ? [root, dir] : [root];
}

module.exports = { prepareStages, stagesPrivately, stageRoot, stageRoots, checked: () => [...verified],
  adopt: list => { for (const [dir, id] of list) verified.set(dir, id); } };
