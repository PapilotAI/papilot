export const kinds = ['domain', 'style'] as const;
export type Kind = typeof kinds[number];
export type Mode = 'off' | 'manual' | 'auto';
export const templates = {
  'domain-learn': 'Extract terminology, definitions, methods, evidence, quantitative findings and limitations. Preserve symbols, units and source anchors. Separate findings from inference.',
  'domain-apply': 'Use relevant terminology and cite supplied sources for factual claims. Identify insufficient or conflicting evidence. Never invent citations.',
  'style-learn': 'Distill transferable writing patterns by section: academic collocations, tense, voice, transitions, framing gaps, equations, comparisons and cautious claims. Use ## General for cross-section guidance. No long quotations or study facts.',
  'style-apply': 'Apply only relevant writing patterns for this section. Preserve meaning, evidence, data, math, LaTeX and citations. Do not copy sentences or transfer claims.'
};
export type Template = keyof typeof templates;
export const estimateTokens = (s: string) => Math.ceil(s.replace(/[^\x00-\x7F]/gu, 'xxxx').length / 3);
export interface Settings {
  domain: Mode; style: Mode;
  budget: number;
  translateBudget: number;
  taskBudget: number;
  domainBudget: number;
  styleBudget: number;
}
export const BUDGET_MAX = 1_000_000;
export const defaults: Settings = {
  domain: 'manual', style: 'off',
  budget: 900, translateBudget: 500, taskBudget: 1500, domainBudget: 16000, styleBudget: 16000,
};
export interface Material {
  id: string; title: string; kind: Kind; hash: string; owner: string; origin: string; enabled: number; learned: number; edited: number;
  missing?: number; stale?: number;
}
export interface Shelf {
  doc: string; main: string; settings: Settings; materials: Material[];
  prompts: Record<Template, { effective: string; personal: string; local: string; history: string[]; personalHistory: string[] }>;
  jobs: { id: string; kind: Kind; status: string; done: number; total: number; error?: string }[];
  grants: { id: string; target: string }[];
  targets: { id: string; name: string }[];
  usage?: { tokens: number; sources: string[] };
  obsidian?: string | null;
}
