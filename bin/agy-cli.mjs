import { agentPath } from './agent-paths.mjs';

export function agyEnvironment(env = process.env) {
  const proxy = env.PAPILOT_AGY_PROXY;
  return {
    ...env,
    PATH: agentPath(env),
    ...(proxy ? { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: '127.0.0.1,localhost' } : {}),
  };
}

/** @returns {{id: string, label: string}[]} */
export function parseAgyModels(stdout) {
  const listing = stdout.trim();
  let records;
  if (listing.startsWith('{')) {
    let result;
    try { result = JSON.parse(listing); } catch { return []; }
    if (result.status !== 'SUCCESS' || result.command?.name !== 'models' || !Array.isArray(result.command.data?.models)) return [];
    records = result.command.data.models;
  } else {
    // Older CLIs emit one model ID and display label per tab-separated line.
    records = listing.split('\n').map(line => {
      const [id, label] = line.split('\t');
      return { id, label };
    });
  }
  return records.flatMap(record => {
    const id = typeof record?.id === 'string' ? record.id.trim() : '';
    const label = typeof record?.label === 'string' ? record.label.trim() : '';
    return /^\S+$/.test(id) && label ? [{ id, label }] : [];
  });
}

/** @param {(args: string[]) => Promise<string>} run */
export async function listAgyModels(run) {
  const args = ['--output-format', 'json', 'models'];
  let stdout;
  try {
    // --output-format is a global option and must precede the subcommand.
    stdout = await run(args);
  } catch (error) {
    const detail = error.stderr || error.message || '';
    // The CLI can time out internally while fetching the catalog. Retry that
    // read once; surface login errors and process deadlines immediately.
    if (/timed out waiting for available models/i.test(detail)) stdout = await run(args);
    else if (/(?:unknown|unrecognized|unsupported|unexpected|invalid|not defined)[^\r\n]*--?output-format|--?output-format[^\r\n]*(?:unknown|unrecognized|unsupported|not defined)/i.test(detail)) stdout = await run(['models']);
    else throw error;
  }
  const models = parseAgyModels(stdout);
  if (!models.length) throw new Error('Antigravity CLI returned no models. Run agy models to check sign-in and model access.');
  return models;
}
