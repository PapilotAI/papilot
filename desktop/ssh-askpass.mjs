import http from 'node:http';

const prompt = Buffer.from(process.argv[2] || '', 'utf8');
const request = http.request({ hostname: '127.0.0.1', port: process.env.PAPILOT_SSH_ASKPASS_PORT, path: '/prompt', method: 'POST', agent: false,
  headers: { 'Content-Length': prompt.length, 'X-Papilot-Askpass-Key': process.env.PAPILOT_SSH_ASKPASS_KEY,
    'X-Papilot-Askpass-Hint': process.env.SSH_ASKPASS_PROMPT || '' } }, response => {
  if (response.statusCode !== 200) { process.exitCode = 1; response.resume(); return; }
  response.pipe(process.stdout, { end: false });
  response.on('end', () => process.stdout.write('\n'));
  response.on('error', () => { process.exitCode = 1; });
});
request.on('error', () => { process.exitCode = 1; });
request.setTimeout(300000, () => request.destroy());
request.end(prompt);
