const chinese = new Map([
  ['Wait for setup to finish.', '请等待环境准备完成。'],
  ['Choose a local environment to inspect.', '请选择要检测的本机或 WSL 环境。'],
  ['Choose a WSL distribution after setup finishes.', '请在环境准备完成后选择 WSL 发行版。'],
  ['Install Linux Node.js 22.22+ and npm, then check again.', '请安装 Linux 版 Node.js 22.22 或更新版本及 npm，再重新检测。'],
  ['Connection or setup cancelled.', '已取消连接或环境准备。'],
  ['SSH authentication cancelled.', '已取消 SSH 身份验证。'],
  ['Enter an SSH host alias or user@hostname.', '请输入 SSH 主机别名或 user@hostname。'],
  ['Choose an installed distribution.', '请选择已安装的发行版。'],
  ['Choose an installed WSL distribution.', '请选择已安装的 WSL 发行版。'],
  ['Install Linux Node.js 22.22+ and npm inside this distribution, then retry.', '请在此发行版中安装 Linux 版 Node.js 22.22 或更新版本及 npm，然后重试。'],
  ['This app has no WSL runtime archive. Build the Windows installer first.', '此版本缺少 WSL 运行包。请先构建 Windows 安装包。'],
  ['Invalid WSL backend identity.', '无法确认 WSL 后端的身份。'],
  ['WSL did not respond. Open the distribution in Windows Terminal and try again.', 'WSL 暂无响应。请在 Windows 终端中打开发行版，再试一次。'],
  ['Windows could not reach this Papilot instance in WSL. Check localhost forwarding and reopen Papilot.', 'Windows 无法访问 WSL 中的 Papilot。请检查本机端口转发，再重新打开 Papilot。'],
  ['Unknown installation guide.', '找不到对应的安装指南。'],
  ['Finish or stop running tasks and builds before switching environments.', '请等待任务和编译结束，或将它们停止后再切换环境。'],
  ['An environment is already opening.', '正在打开一个运行环境，请稍候。'],
  ['Install the OpenSSH client on this computer, then check again.', '请在本机安装 OpenSSH 客户端，再试一次。'],
  ['The SSH server package is missing. Run npm run desktop to build it, or use a packaged Papilot app.', '缺少 SSH 后端安装包。请运行 npm run desktop 构建，或使用已打包的 Papilot。'],
  ['The SSH server package is missing its build identifier. Rebuild Papilot desktop.', 'SSH 后端安装包缺少构建标识。请重新构建 Papilot 桌面应用。'],
  ['The Papilot SSH authentication helper is missing. Rebuild the desktop app.', '缺少 Papilot SSH 身份验证组件。请重新构建桌面应用。'],
  ['Unexpected SSH server upload request.', 'SSH 主机发出了意外的安装包上传请求。'],
  ['Invalid SSH backend handshake.', '无法验证远端 Papilot 后端的握手信息。'],
  ['This SSH alias now points to a different workspace. Reopen Papilot to connect to it.', '此 SSH 别名现在指向另一个工作区。请重新打开 Papilot 以连接该工作区。'],
  ['Install Node.js 22.22+ and npm on this SSH host, then connect again.', '请在 SSH 主机上安装 Node.js 22.22 或更新版本及 npm，然后重新连接。'],
  ['Reconnect from the environment chooser to prepare this SSH host again.', '请从运行环境选择器重新连接，以重新准备此 SSH 主机。'],
  ['The Papilot server upload did not match its checksum. Try connecting again.', '上传的 Papilot 安装包校验失败。请重新连接。'],
  ['The previous Papilot server has not shut down. Retry once it has stopped.', '上一个 Papilot 后端尚未退出。请等待退出后再重试。'],
  ['The Papilot SSH backend stopped during connection.', '连接期间，远端 Papilot 后端已停止。'],
  ['The operation was aborted due to timeout', '操作超时，请重试。'],
]);

const withHost: ReadonlyArray<[RegExp, (value: string) => string]> = [
  [/^OpenSSH could not verify (\S+)\. Verify the server fingerprint in your terminal with ssh \S+, then retry\.$/, host => `OpenSSH 无法验证 ${host}。请在终端运行 ssh ${host} 核对主机指纹，然后重试。`],
  [/^OpenSSH could not sign in to (\S+)\. Check the identity in ~\/\.ssh\/config or load the key into ssh-agent, then retry\.$/, host => `OpenSSH 无法登录 ${host}。请检查 ~/.ssh/config 中的密钥配置，或将密钥载入 ssh-agent，然后重试。`],
  [/^The SSH connection to (\S+) closed\.$/, host => `与 ${host} 的 SSH 连接已关闭。`],
  [/^Papilot started on (\S+), but SSH could not reach it\. Check that the SSH server permits local TCP and Unix socket forwarding\.$/, host => `Papilot 已在 ${host} 启动，但 SSH 无法访问后端。请检查服务器是否允许本地 TCP 和 Unix 套接字转发。`],
  [/^Papilot could not start on the SSH host\. See (.*)\.$/, file => `Papilot 无法在 SSH 主机上启动。请查看 ${file}。`],
];

export function environmentError(message: string, locale: string) {
  if (!/^zh\b/i.test(locale)) return message;
  const [summary] = message.split('\n', 1);
  const translated = chinese.get(summary);
  if (translated) return translated + message.slice(summary.length);
  for (const [pattern, describe] of withHost) {
    const match = pattern.exec(summary);
    if (match) return describe(match[1]) + message.slice(summary.length);
  }
  return message;
}
