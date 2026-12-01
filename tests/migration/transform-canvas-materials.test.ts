import { describe, expect, it } from 'vitest';
import { parseCanvasDocument } from '../../src/canvas/document.ts';
import { migrationFixture, syntheticCipher, time, timestamps } from './transform-fixtures.ts';

describe('legacy media contexts', () => {
  it('writes a URL-free native canvas with durable input/result identities and shared U1 history', () => {
    const input = migrationFixture();
    const ownerId = input.user();
    const projectId = input.add('canvasProject', {
      ownerId,
      name: '画布项目',
      ...timestamps('projects'),
    });
    const canvasId = input.id();
    const textResultId = input.id();
    const oldResultId = input.id();
    const renderId = input.id();
    const direct = input.media(ownerId, 'direct.png', 'image/png');
    const output = input.media(ownerId, 'generated.png', 'image/png');
    const dead = input.media(ownerId, 'history-deleted.png', 'image/png', { deleted: true });
    const nodeId = 'image1';
    const source = { domain: 'canvas', projectId, contextId: canvasId, nodeId };
    const historyId = input.result(ownerId, { source, assetId: output.assetId });
    const tombstoneId = input.result(ownerId, { source, assetId: dead.assetId });
    const savedInput = input.link(direct.assetId);
    input.add('canvas', {
      id: canvasId,
      ownerId,
      projectId,
      title: '画布存量文档',
      ...timestamps('canvas_documents'),
      isStarred: true,
      retiredDirectoryCount: 2,
      document: {
        engineVersion: '12.11.2',
        viewport: { x: 0, y: 0, zoom: 1 },
        records: [
          { id: 'text1', type: 'free-canvas-node', x: 0, y: 0, props: { nodeType: 'text' } },
          {
            id: nodeId,
            type: 'free-canvas-node',
            x: 7,
            y: 2,
            props: {
              nodeType: 'image',
              selectedUrl: 'https://example.invalid/drop',
              nodeResults: { file: '/uploads/unverified.png' },
              unsupported: ['https://example.invalid/no', '/uploads/unverified.png'],
              textSourceIds: ['text1'],
              prompt: '保留参数',
            },
          },
        ],
        businessBindings: [
          {
            id: 'text-image-1',
            fromId: 'text1',
            toId: nodeId,
            role: 'prompt',
            order: 0,
            enabled: true,
          },
        ],
      },
      attachments: [{ nodeId, asset: savedInput }],
      nodeStates: [
        { nodeId: 'text1', currentResultId: textResultId, outputVersion: 1 },
        { nodeId, currentResultId: renderId, outputVersion: 7 },
      ],
      batches: [
        {
          id: input.id(),
          nodeId: 'text1',
          createdAt: time('canvas_node_batches.created_at'),
          outputs: [{ id: textResultId, outputIndex: 0, text: '已保存的文本输出' }],
        },
        {
          id: input.id(),
          nodeId,
          createdAt: time('canvas_node_batches.created_at'),
          usedInputs: [{ nodeId: 'text1', outputVersion: 1, resultId: textResultId }],
          outputs: [
            {
              id: oldResultId,
              outputIndex: 0,
              asset: input.link(dead.assetId, 'result', tombstoneId),
            },
            {
              id: renderId,
              outputIndex: 1,
              asset: input.link(output.assetId, 'result', historyId),
            },
          ],
        },
      ],
    });
    const plan = input.plan();
    const canvas = plan.canvases[0]!;
    expect(canvas.document.records[1]?.props).toMatchObject({
      assetId: direct.storageObjectId,
      nodeType: 'image',
      prompt: '保留参数',
      unsupported: [null, null],
    });
    expect(JSON.stringify(canvas.document)).not.toMatch(
      /https:|\/uploads\/|nodeResults|selectedUrl/,
    );
    expect(parseCanvasDocument(canvas.document).inputs.map((item) => item.positionId)).toEqual(
      canvas.inputs.map((item) => item.positionId),
    );
    const live = plan.history.find((item) => item.sourceId === historyId)!;
    const purged = plan.history.find((item) => item.sourceId === tombstoneId)!;
    expect(live).toMatchObject({
      projectId,
      contextType: 'canvas',
      contextId: canvasId,
      sourceDeleted: false,
      sourceSnapshot: { resultId: renderId, nodeId, canvasTitle: '画布存量文档' },
    });
    expect(purged).toMatchObject({ state: 'purged', assetId: null });
    expect(canvas.nodes.find((node) => node.nodeId === nodeId)).toEqual({
      nodeId,
      nodeType: 'image',
      currentResultId: renderId,
      outputVersion: 7,
    });
    expect(canvas.batches.flatMap((batch) => batch.outputs)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: renderId,
          historyId: live.id,
          assetId: output.storageObjectId,
          outputIndex: 1,
        }),
        expect.objectContaining({
          id: oldResultId,
          historyId: purged.id,
          assetId: dead.storageObjectId,
          outputIndex: 0,
        }),
      ]),
    );
    expect(
      plan.references.find((ref) => ref.positionId === 'result:' + oldResultId)?.assetIds,
    ).toEqual([dead.storageObjectId]);
    expect(plan.report.projectUploadSourceIds).toEqual([savedInput.id]);
    expect(plan.report.sourceCounts).toMatchObject({
      canvasProject: 1,
      canvas: 1,
      retiredStars: 1,
      retiredCanvasDirectories: 2,
    });
  });

  it('maps verified groups and archives the six unsupported videos with their original assets', () => {
    const input = migrationFixture();
    const ownerId = input.user();
    const providerConfigId = input.add('provider', {
      ownerId,
      providerType: 'onelink',
      enabled: true,
      cipher: syntheticCipher(),
      ...timestamps('provider_configs'),
    });
    const groupId = input.add('materialGroup', {
      ownerId,
      upstreamGroupId: 'fixture-remote-group',
      name: '认证组',
      type: 'LivenessFace',
      ...timestamps('material_groups'),
    });
    const expectedAssets: string[] = [];
    for (let index = 0; index < 6; index++) {
      const media = input.media(ownerId, `material-${index}.mp4`, 'video/mp4');
      expectedAssets.push(media.storageObjectId);
      input.add('material', {
        ownerId,
        groupId,
        assetType: 'video',
        upstreamAssetId: 'fixture-remote-video-' + index,
        upstreamStatus: 'Active',
        name: '保留旧视频',
        source: input.link(media.assetId, 'selection'),
        ...timestamps('materials'),
      });
    }
    const image = input.media(ownerId, 'material.png', 'image/png');
    input.add('material', {
      ownerId,
      groupId,
      assetType: 'image',
      upstreamAssetId: 'fixture-remote-image',
      upstreamStatus: 'Failed',
      name: '旧认证图片',
      source: input.link(image.assetId, 'selection'),
      ...timestamps('materials'),
    });
    const plan = input.plan();
    expect(plan.materialGroups).toMatchObject([
      { id: groupId, providerConfigId, authStatus: 'verified', groupType: 'real' },
    ]);
    expect(plan.materials).toMatchObject([
      { state: 'failed', groupId, sourceAssetId: image.storageObjectId },
    ]);
    expect(plan.materialArchive.map((row) => row.sourceAssetId)).toEqual(expectedAssets);
    expect(
      plan.materialArchive.every(
        (row) => row.providerConfigId === providerConfigId && row.groupId === groupId,
      ),
    ).toBe(true);
    expect(plan.report.placements).toMatchObject({
      certifiedMaterials: 7,
      projectUploads: 0,
      history: 0,
      residual: 0,
    });
    expect(plan.assets).toHaveLength(7);
  });
});
