import { describe, expect, it } from 'vitest';
import { classifyByOutline } from '../src';

const src = [
  'from flask import jsonify', // 1
  'import os', // 2
  '', // 3
  '@app.route("/x")', // 4
  'def get_user(user_id):', // 5
  '    data = service.find(user_id)', // 6
  '    return jsonify(data)', // 7
  '', // 8
  'class A:', // 9
  '    def m(self):', // 10
  '        pass', // 11
].join('\n');
const outline = [
  { kind: 'function', name: 'get_user', startLine: 4, endLine: 7, topLevel: true },
  { kind: 'class', name: 'A', startLine: 9, endLine: 11, topLevel: true },
  { kind: 'method', name: 'm', startLine: 10, endLine: 11, topLevel: false },
];
const sel = (startLine: number, startCol: number, endLine: number, endCol: number) => ({
  path: 'a.py',
  startLine,
  startCol,
  endLine,
  endCol,
});
const imported = new Set(['jsonify', 'os']);

describe('classifyByOutline (Python selections)', () => {
  it('a decorated function, from the decorator or the def line, is one function', () => {
    expect(classifyByOutline(src, sel(4, 0, 7, 24), outline, imported).kind).toBe('function');
    expect(classifyByOutline(src, sel(5, 0, 7, 24), outline, imported).kind).toBe('function');
    expect(classifyByOutline(src, sel(10, 4, 11, 12), outline, imported).kind).toBe('function');
  });
  it('identifiers, imported names, imports, calls and multi-declaration blocks', () => {
    expect(classifyByOutline(src, sel(7, 14, 7, 14), outline, imported)).toMatchObject({
      kind: 'reference',
      identifier: 'jsonify',
    });
    expect(classifyByOutline(src, sel(6, 4, 6, 8), outline, imported)).toMatchObject({
      kind: 'identifier',
      identifier: 'data',
    });
    expect(classifyByOutline(src, sel(1, 0, 2, 9), outline, imported).kind).toBe('import');
    expect(classifyByOutline(src, sel(6, 0, 6, 32), outline, imported).kind).toBe('call');
    expect(classifyByOutline(src, sel(4, 0, 11, 12), outline, imported)).toMatchObject({
      kind: 'block',
      spansMultiple: true,
    });
    expect(() => classifyByOutline(src, sel(3, 0, 3, 0), outline, imported)).toThrow();
  });
});
