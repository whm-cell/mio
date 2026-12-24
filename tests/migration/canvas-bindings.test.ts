import { describe, expect, it } from 'vitest';
import { migrationFixture, timestamps } from './transform-fixtures.ts';

function migrate(
  change: Record<string, unknown> = {},
  target = 'image',
  inputs: Record<string, unknown> = { textSourceIds: ['a'] },
) {
  const input = migrationFixture();
  const ownerId = input.user();
  const projectId = input.add('canvasProject', {
    ownerId,
    name: '画布',
    ...timestamps('projects'),
  });
  const node = (id: string, nodeType: string, props = {}) => ({
    id,
    type: 'free-canvas-node',
    x: 0,
    y: 0,
    props: { nodeType, ...props },
  });
  input.add('canvas', {
    ownerId,
    projectId,
    title: '旧连线',
    ...timestamps('canvas_documents'),
    document: {
      engineVersion: '12.11.2',
      viewport: { x: 0, y: 0, zoom: 1 },
      records: [
        node('a', 'text'),
        node('b', target, inputs),
        node('c', 'video', { videoSourceIds: ['b'] }),
      ],
      businessBindings: [
        { id: 'ab', fromId: 'a', toId: 'b', role: 'prompt', order: 0, enabled: true },
        { id: 'bc', fromId: 'b', toId: 'c', role: 'material', order: 1, enabled: true, ...change },
      ],
    },
  });
  return input.plan();
}

describe('legacy xyflow bindings', () => {
  it('keeps endpoints and converts the global index to the target input position', () => {
    const plan = migrate();
    expect(plan.canvases[0]?.document.businessBindings).toEqual([
      { id: 'ab', fromId: 'a', toId: 'b', role: 'prompt', order: 0, enabled: true },
      { id: 'bc', fromId: 'b', toId: 'c', role: 'reference', order: 0, enabled: true },
    ]);
    expect(plan.report.adjustments).toContainEqual(
      expect.objectContaining({ code: 'CANVAS_BINDING_NORMALIZED', field: 'bc' }),
    );
  });
  it.each(['image', 'audio'])('moves text inputs out of the old %s list', (target) => {
    const field = target + 'SourceIds';
    const plan = migrate({}, target, { [field]: ['a'] });
    expect(plan.canvases[0]?.document.records[1]?.props).toMatchObject({
      textSourceIds: ['a'],
      [field]: [],
    });
    expect(plan.report.adjustments).toContainEqual(
      expect.objectContaining({ code: 'CANVAS_PROMPT_INPUTS_SPLIT', field: 'b' }),
    );
  });
  it('rejects ambiguous prompt lists', () => {
    expect(() => migrate({}, 'image', { textSourceIds: ['a'], imageSourceIds: ['a'] })).toThrow(
      'LEGACY_MIGRATION_NATIVE_CANVAS_DOCUMENT_INVALID',
    );
  });
  it('preserves native input order without reporting an adjustment', () => {
    expect(migrate({ role: 'reference', order: 0 }).report.adjustments).toEqual([]);
  });
  it.each([
    { fromId: 'a' },
    { enabled: false },
    { order: 9 },
    { role: 'prompt' },
    { fromId: 'missing' },
  ])('rejects inconsistent bindings %j', (change) => {
    expect(() => migrate(change)).toThrow('LEGACY_MIGRATION_NATIVE_CANVAS_DOCUMENT_INVALID');
  });
});
