// Windows popup with the day's alerts (Arabic-safe: the text travels base64-encoded).
import { spawn } from 'node:child_process';

export function showPopup(text, title = 'TAMARA - الفحص اليومي') {
  if (process.platform !== 'win32' || !text) return false;
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
  const lines = text.split('\n').slice(0, 40).join('\n');
  const ps = `Add-Type -AssemblyName PresentationFramework; ` +
    `$t=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(lines)}')); ` +
    `$h=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(title)}')); ` +
    `[System.Windows.MessageBox]::Show($t,$h,'OK','Warning') | Out-Null`;
  const child = spawn('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')],
    { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  return true;
}
