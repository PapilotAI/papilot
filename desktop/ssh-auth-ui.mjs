const $ = id => document.getElementById(id);
const api = window.papilotSshPrompt;
const prompt = await api.get();
const zh = /^zh\b/i.test(prompt.appearance?.locale || navigator.language), text = (en, cn) => zh ? cn : en;
document.documentElement.lang = zh ? 'zh-CN' : 'en';
if (prompt.appearance) document.documentElement.dataset.theme = prompt.appearance.dark ? 'dark' : 'light';
const confirm = prompt.kind === 'confirm', secret = prompt.kind === 'secret';
const hostKey = confirm && /fingerprint|authenticity of host/i.test(prompt.message);
const fingerprint = hostKey && prompt.message.match(/\b(?:SHA256:[a-z0-9+/=]+|MD5:[a-f0-9:]+)\b/i)?.[0];
$('host').textContent = `Remote SSH · ${prompt.host}`;
$('title').textContent = hostKey ? text('Verify the host key', '确认主机指纹') : confirm ? text('Confirm SSH request', '确认 SSH 请求')
  : secret ? text('SSH authentication', 'SSH 身份验证') : text('Complete SSH verification', '完成 SSH 验证');
$('instructions').hidden = !prompt.instructions || hostKey;
$('instructions').textContent = prompt.instructions;
$('guidance').hidden = !hostKey;
$('guidance').textContent = text('Compare this fingerprint with the one provided by your server administrator before trusting the host.', '信任主机前，请与服务器管理员提供的指纹核对。');
$('fingerprint').hidden = !fingerprint;
$('fingerprint-label').textContent = text('Host fingerprint', '主机指纹');
$('fingerprint-value').textContent = fingerprint || '';
$('message').textContent = prompt.message;
$('secret-field').hidden = !secret;
$('secret-label').textContent = /passphrase/i.test(prompt.message) ? text('Key passphrase', '密钥口令')
  : /verification code|one.time|otp|token code/i.test(prompt.message) ? text('Verification code', '验证码')
  : /password/i.test(prompt.message) ? text('SSH password', 'SSH 密码') : text('SSH response', '验证信息');
$('cancel').textContent = confirm || secret ? text('Cancel', '取消') : text('Close', '关闭');
$('confirm').hidden = !confirm && !secret;
$('confirm').textContent = hostKey ? text('Trust and connect', '信任并连接') : text('Continue', '继续');
(secret ? $('secret') : $('cancel')).focus();

function answer(value) {
  if ($('cancel').disabled) return;
  $('confirm').disabled = $('cancel').disabled = true;
  $('secret').value = '';
  void api.answer(value).catch(() => {});
}
$('prompt').addEventListener('submit', event => {
  event.preventDefault();
  if (secret || confirm) answer(confirm ? 'yes' : $('secret').value);
});
$('secret').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); $('prompt').requestSubmit(); }
});
$('cancel').onclick = () => answer(null);
window.addEventListener('keydown', event => { if (event.key === 'Escape') answer(null); });
