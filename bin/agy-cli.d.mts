export interface AgyModel {
  id: string;
  label: string;
}

export function agyEnvironment(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export function parseAgyModels(stdout: string): AgyModel[];
export function listAgyModels(run: (args: string[]) => Promise<string>): Promise<AgyModel[]>;
