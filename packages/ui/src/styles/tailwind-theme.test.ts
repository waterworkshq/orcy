import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { compile } from 'tailwindcss';
import { build as viteBuild } from 'vite';

const UI_ROOT = resolve(import.meta.dirname, '../..');
const THEME_PATH = resolve(import.meta.dirname, 'tailwind-theme.css');
const INDEX_PATH = resolve(import.meta.dirname, '../index.css');
const DESIGN_SYSTEM_PATH = resolve(import.meta.dirname, 'design-system.css');

const THEME_CSS = readFileSync(THEME_PATH, 'utf8');
const INDEX_CSS = readFileSync(INDEX_PATH, 'utf8');
const DESIGN_SYSTEM_CSS = readFileSync(DESIGN_SYSTEM_PATH, 'utf8');

// Every semantic color token maps to the same-named runtime variable in
// design-system.css.
const COLOR_TOKENS = [
  'surface',
  'surface-container-lowest',
  'surface-container-low',
  'surface-container',
  'surface-container-high',
  'surface-container-highest',
  'surface-bright',
  'surface-variant',
  'on-surface',
  'on-surface-variant',
  'outline',
  'outline-variant',
  'primary',
  'primary-container',
  'primary-foreground',
  'secondary',
  'secondary-container',
  'secondary-foreground',
  'error',
  'error-container',
  'background',
  'foreground',
  'card',
  'card-foreground',
  'popover',
  'popover-foreground',
  'muted',
  'muted-foreground',
  'accent',
  'accent-foreground',
  'destructive',
  'destructive-foreground',
  'border',
  'input',
  'ring',
] as const;

const FONT_ALIASES = {
  grotesk: '"Space Grotesk", system-ui, sans-serif',
  manrope: '"Manrope", system-ui, sans-serif',
  headline: '"Space Grotesk", system-ui, sans-serif',
  display: '"Space Grotesk", system-ui, sans-serif',
  body: '"Manrope", system-ui, sans-serif',
  label: '"Manrope", system-ui, sans-serif',
} as const;

type StyleRule = {
  selectors: string[];
  declarations: string;
  layers: string[];
  atRules: string[];
};

function skipWhitespaceAndComments(css: string, start: number, end: number): number {
  let index = start;
  while (index < end) {
    if (/\s/.test(css[index])) {
      index++;
      continue;
    }
    if (css[index] === '/' && css[index + 1] === '*') {
      const close = css.indexOf('*/', index + 2);
      index = close === -1 ? end : close + 2;
      continue;
    }
    break;
  }
  return index;
}

function skipString(css: string, start: number, end: number): number {
  const quote = css[start];
  let index = start + 1;
  while (index < end) {
    if (css[index] === '\\') {
      index += 2;
      continue;
    }
    if (css[index] === quote) return index + 1;
    index++;
  }
  return end;
}

function findBlockEnd(css: string, openIndex: number, end: number): number {
  let depth = 0;
  let index = openIndex;
  while (index < end) {
    const char = css[index];
    if (char === '"' || char === "'") {
      index = skipString(css, index, end);
      continue;
    }
    if (char === '/' && css[index + 1] === '*') {
      const close = css.indexOf('*/', index + 2);
      index = close === -1 ? end : close + 2;
      continue;
    }
    if (char === '{') depth++;
    if (char === '}') {
      depth--;
      if (depth === 0) return index;
    }
    index++;
  }
  throw new Error('Unbalanced CSS block');
}

function normalizeCss(value: string): string {
  return value
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*:\s*/g, ':')
    .replace(/\s*,\s*/g, ',')
    .replace(/\s*;\s*/g, ';')
    .replace(/;+/g, ';')
    .trim()
    .replace(/;$/, '');
}

function splitSelectors(prelude: string): string[] {
  const selectors: string[] = [];
  let start = 0;
  let depth = 0;
  let index = 0;
  while (index < prelude.length) {
    const char = prelude[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === '"' || char === "'") {
      index = skipString(prelude, index, prelude.length);
      continue;
    }
    if (char === '(' || char === '[') depth++;
    if (char === ')' || char === ']') depth--;
    if (char === ',' && depth === 0) {
      selectors.push(prelude.slice(start, index));
      start = index + 1;
    }
    index++;
  }
  selectors.push(prelude.slice(start));
  return selectors.map((selector) => selector.trim().replace(/\s+/g, ' '));
}

function parseStyleRules(css: string): StyleRule[] {
  const rules: StyleRule[] = [];

  function parseRange(start: number, end: number, layers: string[], atRules: string[]): void {
    let index = skipWhitespaceAndComments(css, start, end);
    while (index < end) {
      if (css[index] === '}') {
        index = skipWhitespaceAndComments(css, index + 1, end);
        continue;
      }

      const preludeStart = index;
      while (index < end) {
        const char = css[index];
        if (char === '"' || char === "'") {
          index = skipString(css, index, end);
          continue;
        }
        if (char === '/' && css[index + 1] === '*') {
          const close = css.indexOf('*/', index + 2);
          index = close === -1 ? end : close + 2;
          continue;
        }
        if (char === '{' || char === ';') break;
        index++;
      }
      if (index >= end) break;

      const prelude = css.slice(preludeStart, index).trim();
      if (css[index] === ';') {
        index = skipWhitespaceAndComments(css, index + 1, end);
        continue;
      }

      const close = findBlockEnd(css, index, end);
      const body = css.slice(index + 1, close);
      if (prelude.startsWith('@')) {
        const name = prelude.slice(1).split(/[\s(;]/, 1)[0].toLowerCase();
        if (name === 'layer') {
          const layerName = prelude.slice('@layer'.length).trim();
          parseRange(index + 1, close, [...layers, layerName || '<anonymous>'], atRules);
        } else if (['media', 'supports', 'container', 'scope', 'starting-style'].includes(name)) {
          parseRange(index + 1, close, layers, [...atRules, prelude]);
        }
      } else {
        rules.push({
          selectors: splitSelectors(prelude),
          declarations: body,
          layers,
          atRules,
        });
      }

      index = skipWhitespaceAndComments(css, close + 1, end);
    }
  }

  parseRange(0, css.length, [], []);
  return rules;
}

function canonicalSelector(selector: string): string {
  return normalizeCss(selector).replace(/"/g, '');
}

function declarationText(rule: StyleRule): string {
  return normalizeCss(rule.declarations);
}

function combinedDeclarations(rules: StyleRule[], selector: string): string {
  const target = canonicalSelector(selector);
  return normalizeCss(
    rules
      .filter((rule) => rule.selectors.some((item) => canonicalSelector(item) === target))
      .map((rule) => rule.declarations)
      .join(';'),
  );
}

function rulesFor(rules: StyleRule[], selector: string): StyleRule[] {
  const target = canonicalSelector(selector);
  return rules.filter((rule) => rule.selectors.some((item) => canonicalSelector(item) === target));
}

function baseRulesMatching(rules: StyleRule[], predicate: (rule: StyleRule) => boolean): StyleRule[] {
  return rules.filter((rule) => rule.layers.includes('base') && predicate(rule));
}

function hasDeclaration(text: string, pattern: RegExp): boolean {
  return pattern.test(text);
}

let compiled: Awaited<ReturnType<typeof compile>>;
let emitCss: (candidates: string[]) => string;
let productionCss: string;
let productionRules: StyleRule[];

beforeAll(async () => {
  const require = createRequire(import.meta.url);
  const tailwindDir = dirname(require.resolve('tailwindcss/package.json'));
  const input = '@import "tailwindcss";\n@import "./styles/tailwind-theme.css";';
  compiled = await compile(input, {
    base: resolve(UI_ROOT, 'src'),
    from: INDEX_PATH,
    loadStylesheet: async (id: string, base: string) => {
      if (id === 'tailwindcss') {
        const path = resolve(tailwindDir, 'index.css');
        return { path, base: tailwindDir, content: readFileSync(path, 'utf8') };
      }
      if (id === './styles/tailwind-theme.css') {
        return { path: THEME_PATH, base: dirname(THEME_PATH), content: THEME_CSS };
      }
      const path = resolve(base, id);
      return { path, base: dirname(path), content: readFileSync(path, 'utf8') };
    },
  });
  emitCss = (candidates: string[]) => compiled.build(candidates);

  const result = await viteBuild({
    root: UI_ROOT,
    configFile: resolve(UI_ROOT, 'vite.config.ts'),
    mode: 'production',
    logLevel: 'silent',
    build: { write: false, emptyOutDir: false },
  });
  const buildResults = (Array.isArray(result) ? result : [result]) as Array<{
    output?: Array<{ type: string; fileName: string; source?: string | Uint8Array }>;
  }>;
  const outputs = buildResults.flatMap((item) => item.output ?? []);
  const cssAssets = outputs
    .filter((item) => item.type === 'asset' && item.fileName.endsWith('.css'))
    .map((item) => ({
      fileName: item.fileName,
      css: typeof item.source === 'string' ? item.source : Buffer.from(item.source ?? []).toString('utf8'),
    }));
  const mainAsset = cssAssets.find((asset) => asset.css.includes('.glass-card'));
  expect(mainAsset, 'production build must emit index.css containing design-system rules').toBeDefined();
  productionCss = mainAsset!.css;
  productionRules = parseStyleRules(productionCss);
}, 60_000);

describe('tailwind-theme.css in the integrated v4 pipeline', () => {
  it('is imported immediately after Tailwind in index.css', () => {
    const imports = Array.from(
      INDEX_CSS.matchAll(/@import\s+(?:"([^"]+)"|'([^']+)')/g),
      (match) => match[1] ?? match[2],
    );
    expect(imports.slice(0, 3)).toEqual([
      './styles/design-system.css',
      'tailwindcss',
      './styles/tailwind-theme.css',
    ]);
    expect(INDEX_CSS).toMatch(/@import\s+['"]tailwindcss['"]\s+source\(none\)/);
    expect(INDEX_CSS).not.toMatch(/@tailwind\s+(?:base|components|utilities)\b/);
  });

  it('scopes source detection to packages/ui/src relative to the theme stylesheet', () => {
    const sourcePaths = compiled.sources
      .filter((source) => !source.negated)
      .map((source) => resolve(source.base, source.pattern));
    expect(sourcePaths).toContain(resolve(UI_ROOT, 'src'));
  });

  it('restores the v3 built-in palette as hex values instead of v4 oklch defaults', () => {
    const output = emitCss(['bg-amber-900', 'text-amber-300', 'dark:bg-amber-900']);
    const normalized = normalizeCss(output);
    expect(normalized).toContain('--color-amber-900:#78350f');
    expect(normalized).toContain('--color-amber-300:#fcd34d');
    expect(normalized).not.toContain('--color-amber-900:oklch');
    expect(normalized).not.toContain('--color-amber-300:oklch');
    expect(combinedDeclarations(parseStyleRules(output), '.bg-amber-900')).toContain(
      'background-color:var(--color-amber-900)',
    );
  });

  it('restores v3 space-y and space-x sibling margin semantics', () => {
    const output = emitCss(['space-y-2', 'space-y-1.5', 'space-x-3']);
    const rules = parseStyleRules(output);
    const flatSelector = (selector: string) => canonicalSelector(selector).replace(/\s+/g, '');
    const spaceY = rules.find((rule) =>
      rule.selectors.some(
        (selector) => flatSelector(selector) === '.space-y-2>:not([hidden])~:not([hidden])',
      ),
    );
    expect(spaceY, 'v3 space-y sibling selector must be generated').toBeDefined();
    expect(declarationText(spaceY!)).toContain('margin-top:calc(var(--spacing) * 2 * (1 - var(--tw-space-y-reverse)))');
    expect(declarationText(spaceY!)).toContain('margin-bottom:calc(var(--spacing) * 2 * var(--tw-space-y-reverse))');
    const spaceYHalf = rules.find((rule) =>
      rule.selectors.some(
        (selector) => flatSelector(selector) === '.space-y-1\\.5>:not([hidden])~:not([hidden])',
      ),
    );
    expect(spaceYHalf, 'decimal spacing values must still generate').toBeDefined();
    expect(declarationText(spaceYHalf!)).toContain('calc(var(--spacing) * 1.5');
    const spaceX = rules.find((rule) =>
      rule.selectors.some(
        (selector) => flatSelector(selector) === '.space-x-3>:not([hidden])~:not([hidden])',
      ),
    );
    expect(spaceX, 'v3 space-x sibling selector must be generated').toBeDefined();
    expect(declarationText(spaceX!)).toContain('margin-left:calc(var(--spacing) * 3 * (1 - var(--tw-space-x-reverse)))');
    // v4's built-in margin-block-end on the preceding sibling must be neutralized
    // so flex containers do not double the gap.
    for (const value of ['2', '1\\.5']) {
      const reset = rules.find((rule) =>
        rule.selectors.some((selector) => flatSelector(selector) === `.space-y-${value}>:not(:last-child)`),
      );
      expect(reset, `space-y-${value} built-in margin-block-end reset`).toBeDefined();
      expect(declarationText(reset!)).toContain('margin-block-end:0');
    }
    const spaceXReset = rules.find((rule) =>
      rule.selectors.some((selector) => flatSelector(selector) === '.space-x-3>:not(:last-child)'),
    );
    expect(spaceXReset, 'space-x built-in margin-inline-end reset').toBeDefined();
    expect(declarationText(spaceXReset!)).toContain('margin-inline-end:0');
  });

  it('restores absolute v3 line-heights for text size scale tokens', () => {
    const output = emitCss(['text-xs', 'text-sm', 'text-base', 'text-lg']);
    const normalized = normalizeCss(output);
    expect(normalized).toContain('--text-xs--line-height:1rem');
    expect(normalized).toContain('--text-sm--line-height:1.25rem');
    expect(normalized).toContain('--text-base--line-height:1.5rem');
    expect(normalized).toContain('--text-lg--line-height:1.75rem');
  });

  it('defines every semantic color as an inline alias of the design-system runtime token', () => {
    const designRoot = DESIGN_SYSTEM_CSS.replace(/\/\*[\s\S]*?\*\//g, '').match(/:root\s*\{([^}]+)\}/)?.[1] ?? '';
    for (const token of COLOR_TOKENS) {
      expect(designRoot, `design-system.css must keep --${token}`).toMatch(new RegExp(`--${token}\\s*:`));
    }

    const output = emitCss(COLOR_TOKENS.map((token) => `bg-${token}`));
    const rules = parseStyleRules(output);
    const normalizedOutput = normalizeCss(output);
    for (const token of COLOR_TOKENS) {
      const declarations = combinedDeclarations(rules, `.bg-${token}`);
      expect(declarations, `.bg-${token}`).toContain(`background-color:var(--${token})`);
      expect(declarations, `.bg-${token} must not double-indirect`).not.toContain('var(--color-');
      expect(normalizedOutput).not.toContain(`--color-${token}:`);
    }

    const hoverOutput = emitCss(['hover:bg-primary/90']);
    const hoverRules = parseStyleRules(hoverOutput);
    expect(hoverOutput).toMatch(
      /\.hover\\:bg-primary\\\/90:hover\s*\{[\s\S]*color-mix\(in oklab,\s*var\(--primary\) 90%,\s*transparent\)/,
    );
    expect(combinedDeclarations(hoverRules, '.hover\\:bg-primary\\/90:hover')).toContain(
      'color-mix(in oklab,var(--primary) 90%,transparent)',
    );
  });

  it('ports radii parity without changing bare rounded', () => {
    const output = emitCss(['rounded', 'rounded-sm', 'rounded-md', 'rounded-lg']);
    const normalized = normalizeCss(output);
    const rules = parseStyleRules(output);
    expect(normalized).toContain('--radius-sm:2px');
    expect(normalized).toContain('--radius-md:6px');
    expect(normalized).toContain('--radius-lg:8px');
    expect(combinedDeclarations(rules, '.rounded-sm')).toBe('border-radius:var(--radius-sm)');
    expect(combinedDeclarations(rules, '.rounded-md')).toBe('border-radius:var(--radius-md)');
    expect(combinedDeclarations(rules, '.rounded-lg')).toBe('border-radius:var(--radius-lg)');
    expect(combinedDeclarations(rules, '.rounded')).toBe('border-radius:0.25rem');
  });

  it('ports all font aliases and explicitly safelists headline, body and label', () => {
    const safelisted = emitCss([]);
    for (const alias of ['headline', 'body', 'label'] as const) {
      expect(safelisted, `.font-${alias} must be generated without source usage`).toContain(`.font-${alias}`);
    }

    const output = emitCss(Object.keys(FONT_ALIASES).map((alias) => `font-${alias}`));
    const rules = parseStyleRules(output);
    const normalized = normalizeCss(output);
    for (const [alias, family] of Object.entries(FONT_ALIASES)) {
      expect(combinedDeclarations(rules, `.font-${alias}`)).toBe(`font-family:var(--font-${alias})`);
      expect(normalized).toContain(`--font-${alias}:${normalizeCss(family)}`);
    }
  });

  it('uses class-based dark mode via the custom variant, not prefers-color-scheme', () => {
    const output = emitCss(['bg-card', 'dark:bg-card']);
    const rules = parseStyleRules(output);
    const darkRule = rules.find((rule) =>
      rule.selectors.some((selector) => canonicalSelector(selector) === '.dark\\:bg-card:is(.dark,.dark *)'),
    );
    expect(darkRule, 'dark utility should target .dark and its descendants').toBeDefined();
    expect(declarationText(darkRule!)).toContain('background-color:var(--card)');
    expect(output).not.toMatch(/prefers-color-scheme/);
  });

  it('ports v3 base parity for borders, button cursor, placeholder and ring defaults', () => {
    const output = emitCss([]);
    const rules = parseStyleRules(output);

    const borderBase = baseRulesMatching(rules, (rule) =>
      rule.selectors.some((selector) => canonicalSelector(selector) === '*') &&
      declarationText(rule).includes('border-color:var(--outline-variant)'),
    );
    expect(borderBase).toHaveLength(1);
    expect(hasDeclaration(declarationText(borderBase[0]), /--tw-ring-color:(rgb\(59 130 246 \/ 0\.5\)|#3b82f680)/)).toBe(true);

    const buttonBase = baseRulesMatching(rules, (rule) =>
      rule.selectors.some((selector) => canonicalSelector(selector).startsWith('button:not(:disabled)')),
    );
    expect(buttonBase).toHaveLength(1);
    expect(declarationText(buttonBase[0])).toContain('cursor:pointer');

    const disabledBase = baseRulesMatching(rules, (rule) =>
      rule.selectors.some((selector) => canonicalSelector(selector) === ':disabled'),
    );
    expect(disabledBase).toHaveLength(1);
    expect(declarationText(disabledBase[0])).toContain('cursor:default');

    const placeholderBase = baseRulesMatching(rules, (rule) =>
      rule.selectors.some((selector) => canonicalSelector(selector) === 'input::placeholder') &&
      rule.selectors.some((selector) => canonicalSelector(selector) === 'textarea::placeholder'),
    );
    expect(placeholderBase).toHaveLength(1);
    expect(declarationText(placeholderBase[0])).toMatch(/color:#9ca3af/);
    expect(declarationText(placeholderBase[0])).toMatch(/opacity:1/);
  });
});

describe('integrated production CSS', () => {
  it('emits v4 production utilities with runtime design-system tokens', () => {
    expect(combinedDeclarations(productionRules, '.rounded-sm')).toBe('border-radius:var(--radius-sm)');
    expect(normalizeCss(productionCss)).toMatch(/--radius-sm:2px/);
    expect(combinedDeclarations(productionRules, '.font-headline')).toBe('font-family:var(--font-headline)');
    expect(combinedDeclarations(productionRules, '.bg-surface-container-high')).toBe(
      'background-color:var(--surface-container-high)',
    );
    expect(combinedDeclarations(productionRules, '.text-primary')).toBe('color:var(--primary)');
    expect(combinedDeclarations(productionRules, '.border-outline-variant')).toContain(
      'border-color:var(--outline-variant)',
    );
    const hoverAlpha = combinedDeclarations(productionRules, '.hover\\:bg-primary\\/90:hover');
    expect(hoverAlpha).toMatch(/color-mix\(in oklab,var\(--primary\) 90%,transparent\)/);
  });

  it('orders layers so Tailwind utilities win over components, app CSS follows utilities and base stays lowest', () => {
    const layerOrder = Array.from(
      productionCss.matchAll(/@layer\s+(properties|theme|base|components|utilities)\s*\{/g),
      (match) => match[1],
    ).filter((name, index, names) => names.indexOf(name) === index);
    expect(layerOrder).toEqual(['properties', 'theme', 'base', 'components', 'utilities']);

    const glassCardRules = rulesFor(productionRules, '.glass-card');
    expect(glassCardRules.length).toBeGreaterThan(0);
    expect(glassCardRules.every((rule) => rule.layers.includes('components'))).toBe(true);

    const buttonRules = rulesFor(productionRules, '.btn-primary');
    expect(buttonRules.length).toBeGreaterThan(0);
    expect(buttonRules.every((rule) => rule.layers.includes('components'))).toBe(true);

    // v3 emitted index.css rules after @tailwind utilities; keeping them in the
    // utilities layer lets .prose h1 beat font-bold by specificity while
    // dark:text-blue-400 still beats .prose a.
    const proseRules = rulesFor(productionRules, '.prose');
    expect(proseRules.length).toBeGreaterThan(0);
    expect(proseRules.every((rule) => rule.layers.includes('utilities'))).toBe(true);

    const proseHeadingRules = rulesFor(productionRules, '.prose h1');
    expect(proseHeadingRules.length).toBeGreaterThan(0);
    expect(proseHeadingRules.every((rule) => rule.layers.includes('utilities'))).toBe(true);

    const utilityRules = rulesFor(productionRules, '.bg-primary');
    expect(utilityRules.length).toBeGreaterThan(0);
    expect(utilityRules.every((rule) => rule.layers.includes('utilities'))).toBe(true);

    const baseBorderRules = baseRulesMatching(productionRules, (rule) =>
      rule.selectors.some((selector) => canonicalSelector(selector) === '*') &&
      declarationText(rule).includes('border-color:var(--outline-variant)'),
    );
    expect(baseBorderRules).toHaveLength(1);

    // Keep these literals split so this test file itself does not make the
    // Tailwind source scanner emit the fixture-only utilities under src/.
    for (const fixtureOnly of [['.pb', '28'].join('-'), ['.md\\:grid-cols', '3'].join('-')]) {
      expect(
        normalizeCss(productionCss),
        `e2e fixture utility ${fixtureOnly} must not leak into production CSS`,
      ).not.toContain(fixtureOnly);
    }
  });

  it('keeps the xyflow overrides unlayered so they still beat the unlayered vendor stylesheet', () => {
    const flowRules = rulesFor(productionRules, '.react-flow__controls button');
    expect(flowRules.length).toBeGreaterThan(0);
    expect(flowRules.every((rule) => rule.layers.length === 0)).toBe(true);
    expect(declarationText(flowRules[0])).toContain('background-color:var(--surface-container)');
  });

  it('computes component/utility cascade and base fallbacks from the production CSS', () => {
    const style = document.createElement('style');
    style.textContent = productionCss;
    document.head.appendChild(style);
    try {
      const card = document.createElement('div');
      card.className = 'glass-card rounded-sm';
      document.body.appendChild(card);
      expect(getComputedStyle(card).borderRadius).toBe('2px');

      const bordered = document.createElement('div');
      bordered.className = 'border border-primary';
      document.body.appendChild(bordered);
      expect(getComputedStyle(bordered).borderColor).toBe('rgb(177, 202, 215)');

      const defaultBorder = document.createElement('div');
      defaultBorder.className = 'border';
      document.body.appendChild(defaultBorder);
      expect(getComputedStyle(defaultBorder).borderColor).toBe('rgb(68, 72, 77)');

      const button = document.createElement('button');
      document.body.appendChild(button);
      expect(getComputedStyle(button).cursor).toBe('pointer');

      const heading = document.createElement('div');
      heading.className = 'font-headline';
      document.body.appendChild(heading);
      expect(getComputedStyle(heading).fontFamily).toContain('Space Grotesk');
    } finally {
      style.remove();
    }
  });
});
