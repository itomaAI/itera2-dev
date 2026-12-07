/**
 * src/core/vfs/copyJson.test.ts
 * copyJson は JSON.parse(JSON.stringify(v)) と同じ物を返す（T-1389）
 */

import { describe, it, expect, vi } from 'vitest';
import { copyJson } from './copyJson';

const viaJson = (v: unknown) => JSON.parse(JSON.stringify(v));

describe('copyJson', () => {
  const CASES: Array<[string, unknown]> = [
    ['flags', { isSystem: false, isTrashed: false, isHidden: true }],
    ['flags with undefined', { isSystem: true, isTrashed: false, isHidden: undefined, isReadonly: undefined }],
    [
      'acl',
      {
        owner: { type: 'user', id: 'local_user' },
        rules: [
          { principal: { type: 'any', id: '*' }, permissions: ['read', 'write'] },
          { principal: { type: 'agent', id: 'Itera_AI' }, permissions: [] },
        ],
      },
    ],
    ['empty', {}],
    ['nested arrays', [[1, 2], [], ['a', null, true]]],
    ['numbers', { a: 1.5, b: -3, c: 0, d: -0 }],
    ['integer-like keys', { b: 1, 2: 'two', a: 2, 1: 'one' }],
    ['null proto', Object.assign(Object.create(null), { x: 1 })],
    ['NaN', { a: NaN, b: Infinity }],
    ['array with undefined', [1, undefined, 3]],
    ['sparse array', [1, , 3]], // eslint-disable-line no-sparse-arrays
    ['date', { at: new Date(0) }],
    ['function value', { f: () => 1, x: 1 }],
    ['proto key', JSON.parse('{"__proto__": {"x": 1}, "y": 2}')],
    [
      'class instance',
      new (class K {
        a = 1;
      })(),
    ],
    ['primitives', 'str'],
    ['null', null],
  ];

  for (const [name, value] of CASES) {
    it(`${name}: JSON の往復と同じ`, () => {
      const out = copyJson(value);
      expect(JSON.stringify(out)).toBe(JSON.stringify(viaJson(value)));
      expect(out).toStrictEqual(viaJson(value));
      if (value && typeof value === 'object') expect(out).not.toBe(value);
    });
  }

  it('-0 は 0 になる（JSON と同じ）', () => {
    expect(Object.is(copyJson({ z: -0 }).z, 0)).toBe(true);
  });

  it('undefined そのものは前と同じく SyntaxError、循環は TypeError', () => {
    expect(() => copyJson(undefined)).toThrow(SyntaxError);
    const a: any = { x: 1 };
    a.self = a;
    expect(() => copyJson(a)).toThrow(TypeError);
  });

  it('写しは元と繋がっていない（入れ子まで）', () => {
    const src = { owner: { id: 'a' }, rules: [{ permissions: ['read'] }] };
    const out = copyJson(src);
    out.owner.id = 'b';
    out.rules[0].permissions.push('write');
    expect(src).toEqual({ owner: { id: 'a' }, rules: [{ permissions: ['read'] }] });
  });
  it('flags・acl の形（値が undefined の鍵を含む）は JSON の往復に落とさない（速い道のまま。T-1389 で生き残った改変 M22）', () => {
    const spy = vi.spyOn(JSON, 'stringify');
    try {
      copyJson({ isSystem: false, isTrashed: false, isHidden: undefined });
      copyJson({
        owner: { type: 'user', id: 'u' },
        rules: [{ principal: { type: 'any', id: '*' }, permissions: ['read'] }],
      });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
