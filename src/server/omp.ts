import { spawnCommand } from '../../bin/agent-paths.mjs';
import type { AcpProfile } from './acp.ts';
import { SessionAcpAgent } from './codebuddy.ts';

// omp owns its providers, logins, skills and settings. Its approval mode is
// fixed when `omp acp` starts and ACP has no per-session field for it, so each
// task runs in a process launched with the mode its permissions select. Naming
// the mode overrides the one in the user's omp settings (yolo unless changed);
// their per-tool `tools.approval` rules still apply in every mode.
export const OMP_PROFILE: AcpProfile = {
  id: 'omp', name: 'omp', bin: 'omp', binEnv: 'PAPILOT_OMP_BIN', args: ['acp'], modes: ['default'], readOnly: false, requireModels: true,
  launchPermissions: {
    supervised: { args: ['--approval-mode', 'always-ask'], label: 'Supervised', detail: 'Ask before commands and file changes.' },
    workspace: { args: ['--approval-mode', 'write'], label: 'Default', detail: 'Ask before commands' },
    full: { args: ['--approval-mode', 'yolo'], label: 'YOLO', detail: 'Approve all tools' },
  },
  setup: 'Install omp from https://omp.sh and sign in by running omp and /login on this host, then select Reconnect. Set PAPILOT_OMP_BIN if omp is not on PATH.',
};

// A workflow helper is answered per file change against its delegated files,
// so its only choice is the mode that asks before changes, not just commands.
export const OMP_HELPER_PROFILE: AcpProfile = { ...OMP_PROFILE, launchPermissions: { workspace: OMP_PROFILE.launchPermissions!.supervised } };

export class OmpAgent extends SessionAcpAgent {
  constructor(binary?: string, launch?: typeof spawnCommand) { super(OMP_PROFILE, binary, launch); }
}
