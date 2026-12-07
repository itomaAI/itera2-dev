import { describe, it, expect } from 'vitest';
import { buildSystemPrompt, type PromptRole } from './system_prompts';
import { normalizeGuestPaths } from '../core/sys/GuestPaths';
import { RESERVED_SYSTEM_TAGS } from '../core/cognitive/Translator';

/**
 * The order of the prompt (T-1394, from the measurements of T-1393).
 *
 * Models that drift from LPML (prose before the first tag, no terminal tag, vendor tool-call markup) drift much less when
 * the LPML rules are the last thing they read and the shape of a turn is spelled out there. Moving the rules back to the
 * top, or putting reference text after them, undoes that: these tests hold the order, not the wording.
 */
const paths = normalizeGuestPaths({ agent: { home: 'brain', init: 'brain/start.md' }, user: { home: 'stuff' } }).paths;
const variants: Array<[string, string]> = [
  ['root', buildSystemPrompt({ paths })],
  ['root, no paths', buildSystemPrompt()],
  ['root with thinking', buildSystemPrompt({ paths, thinkingTag: true })],
  ['sub', buildSystemPrompt({ paths, role: 'sub' as PromptRole })],
];
const at = (p: string, needle: string): number => {
  const i = p.indexOf(needle);
  expect(i, `missing: ${needle}`).toBeGreaterThanOrEqual(0);
  return i;
};

describe.each(variants)('layout of the system prompt (%s)', (_name, p) => {
  it('opens with the output protocol', () => {
    expect(at(p, '<rule name="output_protocol">')).toBeLessThan(at(p, '<rule name="identity">'));
    expect(p.indexOf('<rule name=')).toBe(at(p, '<rule name="output_protocol">'));
  });

  it('puts the LPML core rules after the reference text (identity, environment, tools, basic tags)', () => {
    const rules = at(p, '<rule name="root_law">');
    for (const earlier of [
      '<rule name="identity">',
      '<rule name="environmental_physics">',
      '<define_tag name="read">',
      '<define_tag name="reset_session">',
      '<define_tag name="memo">',
      '<define_tag name="finish">',
      '<rule name="host_messages">',
    ]) {
      expect(at(p, earlier), earlier).toBeLessThan(rules);
    }
    expect(rules).toBeLessThan(at(p, '<rule name="lpml_syntax">'));
    expect(at(p, '<rule name="lpml_syntax">')).toBeLessThan(at(p, '<rule name="turn_lifecycle">'));
    expect(at(p, '<rule name="turn_lifecycle">')).toBeLessThan(at(p, '<rule name="parallel_execution">'));
  });

  it('ends with the shape of a turn: nothing follows turn_structure', () => {
    const last = at(p, '<rule name="turn_structure">');
    expect(p.lastIndexOf('<rule name=')).toBe(last);
    expect(p.lastIndexOf('<define_tag name=')).toBeLessThan(last);
    expect(p.endsWith('<finish />\n</rule>')).toBe(true);
  });

  it('shows the two turn shapes with their tags at the start of a line', () => {
    const shape = p.slice(at(p, '<rule name="turn_structure">'));
    expect(shape).toMatch(/\n<memo>[^\n]*<\/memo>\n<read path="example\.txt" \/>\n<yield \/>\n/);
    expect(shape).toMatch(/\n<report>\n[^\n]+\n<\/report>\n<finish \/>\n<\/rule>$/);
  });

  it('describes the tags only the host writes in one rule, and does not define them as tags to write', () => {
    const a = at(p, '<rule name="host_messages">');
    const rule = p.slice(a, p.indexOf('</rule>', a));
    for (const tag of RESERVED_SYSTEM_TAGS) {
      expect(rule, tag).toContain(`- \`${tag}\`:`);
      expect(p).not.toContain(`<define_tag name="${tag}">`);
    }
  });

  it('leaves no template marker behind', () => {
    expect(p).not.toContain('{{lt}}');
    expect(p).not.toContain('{{block:');
  });
});
