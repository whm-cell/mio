import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  parseScriptDocument,
  parseStoryboardWorkbook,
  STORYBOARD_SHOT_FIELDS,
} from '../../src/drama/imports/index.ts';
import { inflatePart } from '../../src/drama/imports/limits.ts';
import {
  classicWordDocument,
  classicWordText,
  storyboardHeaders,
  storyboardShotRow,
  storyboardWorkbook,
  wordDocument,
} from './import-formats-fixture.ts';

const invalid = { status: 400, code: 'IMPORT_INVALID' };

describe('剧本原件', () => {
  it('读取 UTF-8 和 BOM，保留 Markdown 正文和 Markdown 换行用空格', () => {
    expect(parseScriptDocument('script.TXT', Buffer.from('\ufeff场景一\r\n下雨\r落幕'))).toBe(
      '场景一\n下雨\n落幕',
    );
    expect(parseScriptDocument('script.md', Buffer.from('# 场景一  \n灯亮\n'))).toBe(
      '# 场景一  \n灯亮\n',
    );
  });

  it('读取真实 Word 97 二进制正文和 Markdown 长扩展名', () => {
    const document = classicWordDocument();
    expect(parseScriptDocument('剧本.DOC', document)).toBe(classicWordText);
    expect(parseScriptDocument('剧本.markdown', Buffer.from('# 标题  \n换行'))).toBe(
      '# 标题  \n换行',
    );
  });

  it('拒绝伪装成旧 Word 的 DOCX 和截断的复合文件', () => {
    expect(() => parseScriptDocument('改名.doc', wordDocument('<w:p/>'))).toThrow(
      expect.objectContaining(invalid),
    );
    expect(() => parseScriptDocument('截断.doc', classicWordDocument().subarray(0, -512))).toThrow(
      expect.objectContaining(invalid),
    );
  });

  it('还原 Word 段落、行内断行、实体与表格内正文', () => {
    const word = wordDocument(
      '<w:p><w:r><w:t xml:space="preserve">雨 &amp; 风 </w:t><w:tab/><w:t>入夜</w:t><w:br/><w:t>门开</w:t></w:r></w:p>' +
        '<w:p><w:del w:id="1" w:author="测试"><w:r><w:delText>已删</w:delText></w:r></w:del><w:r><w:t>&#x6625;&#38632;</w:t></w:r></w:p>' +
        '<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="8000"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t><![CDATA[场记：<终幕>]]></w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    );
    expect(parseScriptDocument('剧本.docx', word)).toBe('雨 & 风 \t入夜\n门开\n春雨\n场记：<终幕>');
  });

  it('拒绝非 UTF-8 文本、空白正文、错格式与 Office 损坏', () => {
    expect(() => parseScriptDocument('剧本.txt', Buffer.from([0xc3, 0x28]))).toThrow(
      expect.objectContaining(invalid),
    );
    expect(() => parseScriptDocument('剧本.txt', Buffer.from('\n　\t'))).toThrow(
      expect.objectContaining(invalid),
    );
    expect(() => parseScriptDocument('剧本.rtf', Buffer.from('场景一'))).toThrow(
      expect.objectContaining(invalid),
    );
    expect(() => parseScriptDocument('剧本.docx', wordDocument('<w:p/>'))).toThrow(
      expect.objectContaining(invalid),
    );
    expect(() => parseScriptDocument('剧本.docx', wordDocument('<w:p></w:body>'))).toThrow(
      expect.objectContaining(invalid),
    );
    expect(() => parseScriptDocument('剧本.docx', wordDocument('<w:p/>').subarray(0, -4))).toThrow(
      expect.objectContaining(invalid),
    );
  });

  it('按 UTF-8 字节校验正文大小，并在解压时强制预算', () => {
    const within = '剧'.repeat(87_381) + '!';
    expect(parseScriptDocument('剧本.md', Buffer.from(within))).toBe(within);
    expect(() => parseScriptDocument('剧本.md', Buffer.from(within + '!'))).toThrow(
      expect.objectContaining({ status: 413, code: 'SCRIPT_TOO_LARGE' }),
    );
    expect(() => inflatePart(deflateSync(Buffer.from('短文本')), 2)).toThrow(
      expect.objectContaining({ status: 413, code: 'IMPORT_TOO_LARGE' }),
    );
  });
});

describe('Excel 分镜原件', () => {
  it('按工作簿顺序解析共享字符串、显式集号、稀疏行和台词', () => {
    const workbook = storyboardWorkbook(
      [
        { name: '空表', rows: [[], [' ']] },
        {
          name: '007、初遇 & 路口',
          rowNumbers: [1, 4, 7, 1_048_576],
          rows: [
            storyboardHeaders,
            [' ', null, ' '],
            [
              8,
              { runs: ['门外', ' & 风'] },
              '近景',
              ' 固定镜头 ',
              '平视拍摄',
              '中心构图',
              null,
              '风声',
              '旁白： 内容\r\n\n小雨: 下雨啦:快走。',
              '4秒',
            ],
            [3, '小雨挥手', '中景', '跟拍镜头', '侧面视角拍摄', '三分法构图', null, null, null, 15],
          ],
        },
        { name: '只有表头', rows: [storyboardHeaders] },
        { name: '回家', rows: [storyboardHeaders, storyboardShotRow] },
      ],
      'shared',
    );
    const [first, second] = parseStoryboardWorkbook(workbook, 'project');
    expect(first).toMatchObject({
      episodeNumber: 7,
      title: '初遇 & 路口',
      shots: [
        {
          shotNumber: 8,
          sourceRow: { sheetNumber: 2, rowNumber: 7, headerRow: 1, sheetName: '007、初遇 & 路口' },
          description: '门外 & 风',
          framing: '近景',
          cameraMotion: '固定机位',
          angle: '平视拍摄',
          composition: '中心构图',
          lighting: '',
          ambientSound: '风声',
          dialogues: [
            { speaker: '旁白', text: '内容' },
            { speaker: '小雨', text: '下雨啦:快走。' },
          ],
          durationSeconds: 4,
        },
        {
          shotNumber: 3,
          sourceRow: { rowNumber: 1_048_576 },
          description: '小雨挥手',
          framing: '中景',
          cameraMotion: '跟拍镜头',
          angle: '侧面视角拍摄',
          composition: '三分法构图',
          lighting: '',
          ambientSound: '',
          dialogues: [],
          durationSeconds: 15,
        },
      ],
    });
    expect(second).toMatchObject({
      episodeNumber: 2,
      title: '回家',
      shots: [{ shotNumber: 1, durationSeconds: 4 }],
    });
    expect(STORYBOARD_SHOT_FIELDS.cameraMotion).not.toContain('固定镜头');
  });

  it('解析内联字符串，单集只接受一张有效工作表', () => {
    const data = { name: '01 初遇', rows: [storyboardHeaders, storyboardShotRow] };
    expect(
      parseStoryboardWorkbook(
        storyboardWorkbook([{ name: '空表', rows: [[''], []] }, data]),
        'episode',
      ),
    ).toMatchObject([
      {
        episodeNumber: 1,
        title: '初遇',
        shots: [{ description: '小雨站在路口', dialogues: [{ speaker: '小雨', text: '到了' }] }],
      },
    ]);
    expect(() =>
      parseStoryboardWorkbook(storyboardWorkbook([data, { ...data, name: '回家' }]), 'episode'),
    ).toThrow(
      expect.objectContaining({ ...invalid, message: expect.stringContaining('仅有 1 张') }),
    );
    for (const scope of ['episode', 'project'] as const) {
      expect(() =>
        parseStoryboardWorkbook(
          storyboardWorkbook([{ name: '未填写', rows: [storyboardHeaders] }]),
          scope,
        ),
      ).toThrow(expect.objectContaining(invalid));
    }
  });

  it.each([
    ['07_城门', '城门'],
    ['07城门', '城门'],
    ['07', '未命名'],
  ])('从工作表名 %s 保留原集号和物理行', (name, title) => {
    expect(
      parseStoryboardWorkbook(
        storyboardWorkbook([
          { name, rows: [storyboardHeaders, storyboardShotRow], rowNumbers: [2, 5] },
        ]),
        'project',
      ),
    ).toMatchObject([
      { episodeNumber: 7, title, shots: [{ sourceRow: { sheetName: name, rowNumber: 5 } }] },
    ]);
  });

  it('拒绝项目集号冲突和超过 200 张有效工作表', () => {
    const data = { name: '02.显式集号', rows: [storyboardHeaders, storyboardShotRow] };
    expect(() =>
      parseStoryboardWorkbook(storyboardWorkbook([data, { ...data, name: '顺序集号' }]), 'project'),
    ).toThrow(
      expect.objectContaining({ ...invalid, message: expect.stringContaining('分集编号重复') }),
    );
    const sheets = Array.from({ length: 201 }, (_, index) => ({
      ...data,
      name: `${index + 1}、第${index + 1}集`,
    }));
    expect(
      parseStoryboardWorkbook(storyboardWorkbook(sheets.slice(0, 200)), 'project'),
    ).toHaveLength(200);
    expect(() => parseStoryboardWorkbook(storyboardWorkbook(sheets), 'project')).toThrow(
      expect.objectContaining({ ...invalid, message: expect.stringContaining('1 至 200 张') }),
    );
  });

  it('读取说明下方乱序和别名表头，保留实体、额外列与原行号', () => {
    const bytes = storyboardWorkbook([
      {
        name: '3、北窗',
        rowNumbers: [1, 11, 14, 37],
        rows: [
          ['分镜制作说明'],
          ['出场角色', 'Shot Size', '动作描述', '镜次', 'Duration', '关键道具', '备注'],
          ['小雨', '近景', '握住铜戒', 7, 8, '铜戒', '横版专用'],
          [null, null, '炉火熄灭', null, null, null, '空镜'],
        ],
      },
    ]);
    const [episode] = parseStoryboardWorkbook(bytes, 'project');
    expect(episode).toMatchObject({
      episodeNumber: 3,
      title: '北窗',
      shots: [
        {
          shotNumber: 7,
          description: '握住铜戒',
          framing: '近景',
          durationSeconds: 8,
          sourceRow: { sheetNumber: 1, sheetName: '3、北窗', headerRow: 11, rowNumber: 14 },
          sourceFields: expect.arrayContaining([{ column: 7, header: '备注', value: '横版专用' }]),
          subjects: { 人物: '小雨', 道具: '铜戒' },
        },
        {
          shotNumber: 1,
          description: '炉火熄灭',
          framing: '中景',
          cameraMotion: '固定机位',
          durationSeconds: 5,
          sourceRow: { rowNumber: 37 },
        },
      ],
    });
    expect(() =>
      parseStoryboardWorkbook(
        storyboardWorkbook([
          { name: '说明', rowNumbers: [61, 62], rows: [storyboardHeaders, storyboardShotRow] },
        ]),
        'project',
      ),
    ).toThrow(expect.objectContaining(invalid));
  });

  it.each([
    [1, '请输入', '占位'],
    [2, '请从括号中选择填入（全景、特写）', '占位'],
    [2, '远景', '景别'],
    [3, '固定', '运镜'],
    [4, '俯拍', '拍摄角度'],
    [5, '未知构图', '构图'],
    [8, '小雨：', '台词分配'],
    [9, '3s', '分镜时长'],
    [9, '16秒', '分镜时长'],
    [9, '04s', '分镜时长'],
    [9, '4 ss', '分镜时长'],
    [9, '4分钟', '分镜时长'],
    [9, 4.5, '分镜时长'],
  ])('拒绝第 %i 列无效值 %s', (column, value, field) => {
    const row: (string | number)[] = [...storyboardShotRow];
    row[column] = value;
    const workbook = storyboardWorkbook([{ name: '分镜', rows: [storyboardHeaders, row] }]);
    expect(() => parseStoryboardWorkbook(workbook, 'project')).toThrow(
      expect.objectContaining({ ...invalid, message: expect.stringContaining(field) }),
    );
  });

  it('拒绝重复镜号和损坏的工作簿', () => {
    const workbook = storyboardWorkbook([
      { name: '分镜', rows: [storyboardHeaders, storyboardShotRow, storyboardShotRow] },
    ]);
    expect(() => parseStoryboardWorkbook(workbook, 'project')).toThrow(
      expect.objectContaining({ ...invalid, message: expect.stringContaining('分镜号重复') }),
    );
    expect(() => parseStoryboardWorkbook(workbook.subarray(0, -9), 'project')).toThrow(
      expect.objectContaining(invalid),
    );
  });
});
