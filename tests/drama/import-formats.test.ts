import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  parseScriptDocument,
  parseStoryboardWorkbook,
  STORYBOARD_SHOT_FIELDS,
} from '../../src/drama/imports/index.ts';
import { inflatePart } from '../../src/drama/imports/limits.ts';
import {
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
    expect(parseScriptDocument('script.TXT', Buffer.from('\ufeff\ufeff原稿'))).toBe('\ufeff原稿');
    expect(parseScriptDocument('script.md', Buffer.from('# 场景一  \n灯亮\n'))).toBe(
      '# 场景一  \n灯亮\n',
    );
    expect(parseScriptDocument('剧本.markdown', Buffer.from('# 标题  \n换行'))).toBe(
      '# 标题  \n换行',
    );
  });

  it('拒绝 .doc 并提示转成 .docx', () => {
    expect(() => parseScriptDocument('剧本.DOC', Buffer.from('剧本内容'))).toThrow(
      expect.objectContaining({ ...invalid, message: expect.stringContaining('转换为 .docx') }),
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

  it.each(['txt', 'md', 'docx'])('%s 去除首个 BOM、统一换行后按码点限制正文', (ext) => {
    const read = (body: string) => {
      const bytes =
        ext === 'docx'
          ? wordDocument(
              '<w:p><w:r><w:t>\ufeff' + body + '&#13;</w:t><w:t>&#10;终</w:t></w:r></w:p>',
              true,
            )
          : Buffer.from('\ufeff' + body + '\r\n终');
      return parseScriptDocument('剧本.' + ext, bytes);
    };
    for (const size of [299_999, 300_000]) {
      const body = '🌙'.repeat(size - 2);
      expect(read(body)).toBe(body + '\n终');
    }
    expect(() => read('🌙'.repeat(299_999))).toThrow(
      expect.objectContaining({
        status: 413,
        code: 'SCRIPT_TOO_LARGE',
        publicMessage: '剧本正文超过 30 万字符，请精简内容后重试。',
      }),
    );
  });

  it('提取原件不足 256 KiB 的压缩 Word 中的 9 万汉字', () => {
    const text = '剧'.repeat(90_000);
    const bytes = wordDocument('<w:p><w:r><w:t>' + text + '</w:t></w:r></w:p>', true);
    expect(bytes.length).toBeLessThan(256 * 1024);
    expect(parseScriptDocument('剧本.docx', bytes)).toBe(text);
  });

  it('在解压时强制 32 MiB 预算', () => {
    const bomb = wordDocument(' '.repeat(32 * 1024 * 1024), true);
    expect(() => parseScriptDocument('剧本.docx', bomb)).toThrow(
      expect.objectContaining({
        status: 413,
        code: 'IMPORT_TOO_LARGE',
        publicMessage: 'Office 解压内容超过 32 MiB',
      }),
    );
    expect(() => inflatePart(deflateSync(Buffer.from('短文本')), 2)).toThrow(
      expect.objectContaining({
        status: 413,
        code: 'IMPORT_TOO_LARGE',
        publicMessage: '文件解压内容超过 32 MiB',
      }),
    );
  });
});

describe('Excel 分镜模板', () => {
  const templateRow = [
    1,
    '请输入',
    '请从括号中选择填入（全景、中景、近景、特写）',
    '请从括号中选择填入（固定镜头、跟拍镜头、环绕镜头、缓推镜头、缓拉镜头、左摇镜头、右摇镜头、左移镜头、右移镜头、上升镜头、下降镜头）',
    '请从括号中选择填入（平视拍摄、仰视拍摄、俯视拍摄、左侧45度拍摄、右侧45度拍摄、正面视角拍摄、背面视角拍摄、侧面视角拍摄、过肩镜头拍摄、主观镜头拍摄）',
    '请从括号中选择填入（三分法构图、）中心构图、前景构图、对角线构图、对称构图、框架构图、三角形构图、留白构图、引导线构图）',
    '请输入',
    '请输入',
    '旁白：\u00a0内容\n角色A：内容\n角色B：内容',
    '3s',
  ] as const;
  const secondSheet = { name: '02.单集名称', rows: [storyboardHeaders, templateRow] };

  it('原样双表模板跳过所有示例后没有有效工作表', () => {
    const bytes = storyboardWorkbook(
      [{ ...secondSheet, name: '01.单集名称' }, secondSheet],
      'shared',
    );
    expect(() => parseStoryboardWorkbook(bytes, 'project')).toThrow(
      expect.objectContaining({ ...invalid, message: expect.stringContaining('有效工作表') }),
    );
  });

  it.each(['project', 'episode'] as const)(
    '%s 跳过占位行和占位表，按原行号保留真实镜头',
    (scope) => {
      const bytes = storyboardWorkbook(
        [
          {
            name: '01.单集名称',
            rows: [storyboardHeaders, templateRow, [null, '推门'], [2, '进屋'], [null, '落座']],
          },
          secondSheet,
        ],
        'shared',
      );
      expect(parseStoryboardWorkbook(bytes, scope)).toMatchObject([
        {
          episodeNumber: 1,
          shots: [
            { shotNumber: 1, description: '推门', sourceRow: { sheetNumber: 1, rowNumber: 3 } },
            { shotNumber: 2, description: '进屋', sourceRow: { rowNumber: 4 } },
            { shotNumber: 3, description: '落座', sourceRow: { rowNumber: 5 } },
          ],
        },
      ]);
    },
  );

  it('按别名表头识别稀疏占位行，示例中的文本镜号不与真实镜号冲突', () => {
    const bytes = storyboardWorkbook([
      {
        name: '初遇',
        rows: [
          ['时长', '镜号', '画面', '对白'],
          [' 5S ', '1', null, '角色A：内容'],
          ['5s', 1, '小雨回头'],
        ],
      },
    ]);
    expect(parseStoryboardWorkbook(bytes, 'episode')).toMatchObject([
      { shots: [{ shotNumber: 1, description: '小雨回头', sourceRow: { rowNumber: 3 } }] },
    ]);
  });

  it.each([{ row: [1, '5s'] }, { row: [1] }, { row: [null, '5s'] }, { row: [null, '3s'] }])(
    '仅有镜号或时长的行 $row 缺少画面描述，不能作为占位行跳过',
    ({ row }) => {
      const bytes = storyboardWorkbook([
        { name: '初遇', rows: [['分镜号', '分镜时长', '画面描述'], [2, '4s', '街口'], row] },
      ]);
      expect(() => parseStoryboardWorkbook(bytes, 'project')).toThrow(
        expect.objectContaining({ ...invalid, message: '第 1 张工作表第 3 行缺少画面描述' }),
      );
    },
  );

  it.each([
    { row: [null, '小雨：到了'], error: '缺少画面描述' },
    { row: ['小雨回头', null, templateRow[2]], error: '景别仍是模板占位内容' },
    { row: [null, null, null, '原表备注'], error: '缺少画面描述' },
    { row: ['请输入', null, null, '原表备注'], error: '画面描述仍是模板占位内容' },
  ])('已有有效镜头时仍拒绝半填行或带备注的行 $row', ({ row, error }) => {
    const bytes = storyboardWorkbook([
      { name: '初遇', rows: [['画面描述', '台词分配', '景别', '备注'], ['街口'], row] },
    ]);
    expect(() => parseStoryboardWorkbook(bytes, 'project')).toThrow(
      expect.objectContaining({ ...invalid, message: expect.stringContaining(error) }),
    );
  });

  it.each([
    [1, 2],
    [9, '小雨：到了'],
    [10, 5],
    [10, '5秒'],
  ])('仅将模板第 %i 列改成 %s 也不能跳过整行', (column, value) => {
    const row: (string | number)[] = [...templateRow];
    row[column - 1] = value;
    const bytes = storyboardWorkbook([
      { name: '初遇', rows: [storyboardHeaders, row, [null, '街口']] },
    ]);
    expect(() => parseStoryboardWorkbook(bytes, 'project')).toThrow(
      expect.objectContaining({
        ...invalid,
        message: expect.stringContaining('画面描述仍是模板占位内容'),
      }),
    );
  });

  it('读取 ml_template 双集的固定镜头、旁白、嵌套冒号与 4s–7s 时长', () => {
    const fixed = ['全景', '固定镜头', '平视拍摄', '中心构图', '日光', '风声'];
    const push = ['近景', '缓推镜头', '平视拍摄', '三分法构图', '暖光', null];
    const bytes = storyboardWorkbook([
      {
        name: '01.重阳糕奇遇(上)',
        rows: [
          storyboardHeaders,
          [1, '众人停下筷子', ...fixed, '（全场寂静）', '4s'],
          [2, '小李子端起重阳糕', ...push, '小李子：（内心：这糕有古怪）', '5s'],
        ],
      },
      {
        name: '02.重阳糕奇遇(下)',
        rows: [
          storyboardHeaders,
          [1, '众人围上来', ...fixed, null, '6s'],
          [2, '盘底露出字迹', ...push, '小李子：快看！', '7s'],
        ],
      },
    ]);
    expect(parseStoryboardWorkbook(bytes, 'project')).toMatchObject([
      {
        episodeNumber: 1,
        title: '重阳糕奇遇(上)',
        shots: [
          {
            cameraMotion: '固定机位',
            dialogues: [{ speaker: '旁白', text: '（全场寂静）' }],
            durationSeconds: 4,
          },
          { dialogues: [{ speaker: '小李子', text: '（内心：这糕有古怪）' }], durationSeconds: 5 },
        ],
      },
      {
        episodeNumber: 2,
        title: '重阳糕奇遇(下)',
        shots: [
          { cameraMotion: '固定机位', durationSeconds: 6 },
          { dialogues: [{ speaker: '小李子', text: '快看！' }], durationSeconds: 7 },
        ],
      },
    ]);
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
