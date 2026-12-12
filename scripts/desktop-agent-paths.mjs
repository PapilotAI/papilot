import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
fs.writeFileSync('.desktop/app/agent-paths.mjs', fs.readFileSync('bin/agent-paths.mjs', 'utf8').replace('../engine/src/core/platform.mjs', './platform.mjs'));
fs.copyFileSync('engine/src/core/platform.mjs', '.desktop/app/platform.mjs');
fs.copyFileSync('bin/update-download.mjs', '.desktop/app/update-download.mjs');
for (const file of ['environment.html', 'environment.css', 'environment-ui.mjs', 'wsl-runtime.mjs', 'ssh-auth.html', 'ssh-auth-ui.mjs', 'ssh-askpass.sh', 'ssh-askpass.mjs']) {
  fs.copyFileSync('desktop/' + file, '.desktop/app/' + file);
}
fs.chmodSync('.desktop/app/ssh-askpass.sh', 0o755);
if (process.platform === 'win32') {
  const framework = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET');
  const csc = ['Framework64', 'Framework'].map(folder => path.join(framework, folder, 'v4.0.30319', 'csc.exe')).find(file => fs.existsSync(file));
  if (!csc) throw new Error('The Windows .NET Framework C# compiler is required to build the SSH authentication helper.');
  execFileSync(csc, ['/nologo', '/target:exe', '/optimize', '/out:' + path.resolve('.desktop/app/ssh-askpass.exe'), path.resolve('desktop/ssh-askpass.cs')], { stdio: 'inherit' });
}
if (process.platform === 'darwin') execFileSync('/usr/bin/xcrun', ['clang', '-O2', '-mmacosx-version-min=13.0', '-fobjc-arc', '-framework', 'AppKit', '-framework', 'ApplicationServices', 'desktop/typeless-keyboard.m', '-o', '.desktop/app/typeless-keyboard'], { stdio: 'inherit' });
