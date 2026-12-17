import { useId, type CSSProperties } from 'react';
import claude from './brand-icons/claude.svg';
import grok from './brand-icons/grok.svg';
import kimi from './brand-icons/kimi.svg';
import glm from './brand-icons/glm.svg';
import zcode from './brand-icons/zcode.svg';
import deepseek from './brand-icons/deepseek.svg';
import qwen from './brand-icons/qwen.svg';
import qoder from './brand-icons/qoder.svg';
import codebuddy from './brand-icons/codebuddy.svg';
import workbuddy from './brand-icons/workbuddy.svg';
import git from './brand-icons/git.svg';
import latex from './brand-icons/latex.svg';
import openai from './brand-icons/openai.svg';
import openrouter from './brand-icons/openrouter.svg';
import mistral from './brand-icons/mistral.svg';
import minimax from './brand-icons/minimax.svg';
import arxiv from './brand-icons/arxiv.svg';
import overleaf from './brand-icons/overleaf.svg';
import github from './brand-icons/github.svg';
import zotero from './brand-icons/zotero.svg';
import { PapilotMark } from './papilot-mark.tsx';
import { Icon } from './icons.tsx';
import './brand-icon.css';

const maskMarks = { chatgpt: openai, claude, grok, kimi, glm, zcode, deepseek, qwen, qoder, codebuddy, workbuddy, git, latex, openai, openrouter, mistral, minimax, arxiv, overleaf, github, zotero };
type InlineBrand = 'papilot' | 'collaboration' | 'antigravity' | 'gemini' | 'codex' | 'opencode' | 'cursor' | 'pi' | 'copilot';
export type Brand = InlineBrand | keyof typeof maskMarks;

const ANTIGRAVITY_PATH = 'M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z';
const GEMINI_PATH = 'M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z';
const CODEX_PATH = 'M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z';
const COPILOT_PATH = 'M19.245 5.364c1.322 1.36 1.877 3.216 2.11 5.817.622 0 1.2.135 1.592.654l.73.964c.21.278.323.61.323.955v2.62c0 .339-.173.669-.453.868C20.239 19.602 16.157 21.5 12 21.5c-4.6 0-9.205-2.583-11.547-4.258-.28-.2-.452-.53-.453-.868v-2.62c0-.345.113-.679.321-.956l.73-.963c.392-.517.974-.654 1.593-.654l.029-.297c.25-2.446.81-4.213 2.082-5.52 2.461-2.54 5.71-2.851 7.146-2.864h.198c1.436.013 4.685.323 7.146 2.864zm-7.244 4.328c-.284 0-.613.016-.962.05-.123.447-.305.85-.57 1.108-1.05 1.023-2.316 1.18-2.994 1.18-.638 0-1.306-.13-1.851-.464-.516.165-1.012.403-1.044.996a65.882 65.882 0 00-.063 2.884l-.002.48c-.002.563-.005 1.126-.013 1.69.002.326.204.63.51.765 2.482 1.102 4.83 1.657 6.99 1.657 2.156 0 4.504-.555 6.985-1.657a.854.854 0 00.51-.766c.03-1.682.006-3.372-.076-5.053-.031-.596-.528-.83-1.046-.996-.546.333-1.212.464-1.85.464-.677 0-1.942-.157-2.993-1.18-.266-.258-.447-.661-.57-1.108-.32-.032-.64-.049-.96-.05zm-2.525 4.013c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zm5 0c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zM7.635 5.087c-1.05.102-1.935.438-2.385.906-.975 1.037-.765 3.668-.21 4.224.405.394 1.17.657 1.995.657h.09c.649-.013 1.785-.176 2.73-1.11.435-.41.705-1.433.675-2.47-.03-.834-.27-1.52-.63-1.813-.39-.336-1.275-.482-2.265-.394zm6.465.394c-.36.292-.6.98-.63 1.813-.03 1.037.24 2.06.675 2.47.968.957 2.136 1.104 2.776 1.11h.044c.825 0 1.59-.263 1.995-.657.555-.556.765-3.187-.21-4.224-.45-.468-1.335-.804-2.385-.906-.99-.088-1.875.058-2.265.394zM12 7.615c-.24 0-.525.015-.84.044.03.16.045.336.06.526l-.001.159a2.94 2.94 0 01-.014.25c.225-.022.425-.027.612-.028h.366c.187 0 .387.006.612.028-.015-.146-.015-.277-.015-.409.015-.19.03-.365.06-.526a9.29 9.29 0 00-.84-.044z';

function AntigravityBrandSvg({ size }: { size: number }) {
  const uid = useId().replaceAll(':', '');
  const clipId = `${uid}-ag-clip`;
  const greenId = `${uid}-ag-green`;
  const amberId = `${uid}-ag-amber`;
  const redId = `${uid}-ag-red`;
  return (
    <svg className="brand-icon brand-icon-svg" data-brand="antigravity" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <defs>
        <clipPath id={clipId}><path d={ANTIGRAVITY_PATH}/></clipPath>
        <radialGradient id={greenId} cx="5.6" cy="10.2" r="9" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#34a853"/>
          <stop offset="48%" stopColor="#34a853" stopOpacity="0.72"/>
          <stop offset="100%" stopColor="#34a853" stopOpacity="0"/>
        </radialGradient>
        <radialGradient id={amberId} cx="10.2" cy="3" r="7.6" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#fbbc05"/>
          <stop offset="52%" stopColor="#f9ab00" stopOpacity="0.78"/>
          <stop offset="100%" stopColor="#fbbc05" stopOpacity="0"/>
        </radialGradient>
        <radialGradient id={redId} cx="16.4" cy="5.6" r="9.4" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ea4335"/>
          <stop offset="50%" stopColor="#ea4335" stopOpacity="0.68"/>
          <stop offset="100%" stopColor="#ea4335" stopOpacity="0"/>
        </radialGradient>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        <rect className="brand-ag-base" width="24" height="24" fill="#3186ff"/>
        <rect className="brand-ag-overlay" width="24" height="24" fill={`url(#${greenId})`}/>
        <rect className="brand-ag-overlay" width="24" height="24" fill={`url(#${amberId})`}/>
        <rect className="brand-ag-overlay" width="24" height="24" fill={`url(#${redId})`}/>
      </g>
    </svg>
  );
}

function GeminiBrandSvg({ size }: { size: number }) {
  const gradId = `${useId().replaceAll(':', '')}-gemini`;
  return (
    <svg className="brand-icon brand-icon-svg" data-brand="gemini" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={gradId} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4285f4"/>
          <stop offset="36%" stopColor="#7c6ce0"/>
          <stop offset="70%" stopColor="#b668b8"/>
          <stop offset="100%" stopColor="#d96570"/>
        </linearGradient>
      </defs>
      <path className="brand-svg-fill" d={GEMINI_PATH} fill={`url(#${gradId})`}/>
    </svg>
  );
}

function CodexBrandSvg({ size }: { size: number }) {
  const gradId = `${useId().replaceAll(':', '')}-codex`;
  return (
    <svg className="brand-icon brand-icon-svg" data-brand="codex" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={gradId} x1="2" y1="1" x2="22" y2="23" gradientUnits="userSpaceOnUse">
          <stop offset="0%" className="brand-codex-start"/>
          <stop offset="55%" className="brand-codex-mid"/>
          <stop offset="100%" className="brand-codex-end"/>
        </linearGradient>
      </defs>
      <path className="brand-svg-fill" fillRule="evenodd" clipRule="evenodd" d={CODEX_PATH} fill={`url(#${gradId})`}/>
    </svg>
  );
}

function OpenCodeBrandSvg({ size }: { size: number }) {
  return (
    <svg className="brand-icon brand-icon-svg" data-brand="opencode" width={size} height={size} viewBox="0 0 32 40" aria-hidden="true" focusable="false">
      <path className="brand-opencode-inner" d="M24 32H8V16H24V32Z"/>
      <path className="brand-opencode-frame" d="M24 8H8V32H24V8ZM32 40H0V0H32V40Z"/>
    </svg>
  );
}

function CursorBrandSvg({ size }: { size: number }) {
  return (
    <svg className="brand-icon brand-icon-svg" data-brand="cursor" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path className="brand-cursor-top" d="M12 0.5 21.96 6.25 2.04 6.25Z"/>
      <path className="brand-cursor-left" d="M2.04 6.25 12 12 12 23.5 2.04 17.75Z"/>
      <path className="brand-cursor-right" d="M21.96 6.25 21.96 17.75 12 23.5Z"/>
      <path className="brand-cursor-wing-top" d="M2.04 6.25 21.96 6.25 12 12Z"/>
      <path className="brand-cursor-wing-bottom" d="M21.96 6.25 12 23.5 12 12Z"/>
    </svg>
  );
}

function PiBrandSvg({ size }: { size: number }) {
  return (
    <svg className="brand-icon brand-icon-svg" data-brand="pi" width={size} height={size} viewBox="145 145 510 510" aria-hidden="true" focusable="false">
      <path className="brand-pi-top" d="M165.29 165.29H517.36V400H400V282.65H165.29Z"/>
      <path className="brand-pi-stem" d="M165.29 282.65H282.65V400H400V517.36H282.65V634.72H165.29Z"/>
      <path className="brand-pi-foot" d="M517.36 400H634.72V634.72H517.36Z"/>
    </svg>
  );
}

function CopilotBrandSvg({ size }: { size: number }) {
  const gradId = `${useId().replaceAll(':', '')}-copilot`;
  return (
    <svg className="brand-icon brand-icon-svg" data-brand="copilot" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={gradId} x1="2" y1="3" x2="22" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0%" className="brand-copilot-start"/>
          <stop offset="55%" className="brand-copilot-mid"/>
          <stop offset="100%" className="brand-copilot-end"/>
        </linearGradient>
      </defs>
      <path className="brand-svg-fill" fillRule="evenodd" d={COPILOT_PATH} fill={`url(#${gradId})`}/>
    </svg>
  );
}

// Decorative beside a visible name. Local assets work offline and inherit theme colors.
export function BrandIcon({ name, size = 24 }: { name: Brand; size?: number }) {
  // Papilot Writer uses Papilot's own mark in full colour; Collaboration mode uses a workflow mark.
  if (name === 'papilot') return <PapilotMark size={size} className="brand-icon" brand="papilot"/>;
  if (name === 'collaboration') return <span className="brand-icon brand-icon-svg" data-brand={name} aria-hidden="true" style={{ width: size, height: size, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}><Icon name="workflow" size={size}/></span>;
  if (name === 'antigravity') return <AntigravityBrandSvg size={size}/>;
  if (name === 'gemini') return <GeminiBrandSvg size={size}/>;
  if (name === 'codex') return <CodexBrandSvg size={size}/>;
  if (name === 'opencode') return <OpenCodeBrandSvg size={size}/>;
  if (name === 'cursor') return <CursorBrandSvg size={size}/>;
  if (name === 'pi') return <PiBrandSvg size={size}/>;
  if (name === 'copilot') return <CopilotBrandSvg size={size}/>;
  return <i className="brand-icon" data-brand={name} aria-hidden="true" style={{ '--brand-image': `url("${maskMarks[name]}")`, width: size, height: size } as CSSProperties}/>;
}
