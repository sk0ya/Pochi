import { describe, expect, it } from 'vitest';
import { FRAME_LABEL_PAD_Y, frameCardOrder, frameContainedIds } from './doc';
import { buildBoard, DEFAULT_ROWS, findFramework, FRAMEWORKS, paletteHex } from './frameworks';
import type { Framework } from './frameworks';
import { FONT_LINE_H } from './types';
import type { Doc, Shape } from './types';

const fw = (id: string): Framework => {
  const found = findFramework(id);
  if (!found) throw new Error(`no such framework: ${id}`);
  return found;
};
const docOf = (framework: Framework): Doc => {
  const board = buildBoard(framework);
  return { shapes: board.shapes, connectors: board.connectors };
};
const byId = (shapes: Shape[], id: string) => shapes.find((s) => s.id === id) as Shape;

describe('the framework catalogue', () => {
  it('gives every framework an id, a name, a description and palette-backed columns', () => {
    expect(FRAMEWORKS.length).toBeGreaterThan(0);
    const ids = new Set<string>();
    for (const framework of FRAMEWORKS) {
      expect(framework.id).toBeTruthy();
      expect(ids.has(framework.id)).toBe(false);
      ids.add(framework.id);
      expect(framework.name).toBeTruthy();
      expect(framework.description).toBeTruthy();
      expect(framework.columns.length).toBeGreaterThanOrEqual(1);
      for (const column of framework.columns) {
        expect(column.label).toBeTruthy();
        expect(() => paletteHex(column.color)).not.toThrow();
      }
      // Row names only make sense under a heading for them.
      if (framework.rowLabels) expect(framework.rowHeader).toBeDefined();
    }
    expect(findFramework('proscons')?.name).toBe('Pros / Cons');
    expect(findFramework('nope')).toBeUndefined();
  });

  it('names the rows of every framework whose rows mean something', () => {
    // A comparison has to say what it is comparing on: these are tables of 観点 × columns,
    // not grids of anonymous boxes.
    for (const id of ['proscons', 'options', 'priority', '5w1h']) expect(fw(id).rowHeader).toBeTruthy();
    // ...while a framework whose rows are just "one more entry" has no such column.
    for (const id of ['kpt', 'minutes', 'cause', 'scope']) expect(fw(id).rowHeader).toBeUndefined();
  });

  it('fills row names in only where the framework itself fixes them', () => {
    // 5W1H's six questions and the matrix's axis are the frame; they are not the user's text.
    expect(fw('5w1h').rowLabels).toHaveLength(6);
    expect(fw('priority').rowLabels).toEqual(['重要', '重要でない']);
    // The 観点 of a comparison is the user's own: suggesting "コスト" would only be something
    // to delete, so those rows ship blank.
    expect(fw('proscons').rowLabels).toBeUndefined();
    expect(fw('options').rowLabels).toBeUndefined();
  });
});

describe('buildBoard', () => {
  it('builds a titled frame with a heading per column and a grid of blank cells', () => {
    const b = buildBoard(fw('kpt'));
    expect(b.name).toBe('KPT');
    expect(b.shapes[0]).toMatchObject({ id: 'board', kind: 'frame', label: 'KPT' });
    // headings are text, not cells — nothing invites writing content into them
    const headings = b.shapes.filter((s) => s.kind === 'text');
    expect(headings.map((s) => s.label)).toEqual(['Keep', 'Problem', 'Try']);
    expect(headings[0].color).toBe(paletteHex('green'));
    expect(headings[1].color).toBe(paletteHex('red'));
    const cells = b.shapes.filter((s) => s.kind === 'rect');
    expect(cells).toHaveLength(3 * DEFAULT_ROWS);
    for (const cell of cells) expect(cell.label).toBe('');
    expect(b.connectors).toEqual([]);
  });

  it('gives a named-row framework a leading column, blank unless the framework fixes the names', () => {
    const b = buildBoard(fw('proscons'));
    expect(byId(b.shapes, 'corner').label).toBe('観点');
    expect(['r0', 'r1', 'r2'].map((id) => byId(b.shapes, id).label)).toEqual(['', '', '']);
    // the row-name column leads, narrower than the value columns it names
    const rowName = byId(b.shapes, 'r0');
    const firstValue = byId(b.shapes, 'c0-0');
    expect(rowName.x).toBeLessThan(firstValue.x);
    expect(rowName.w).toBeLessThan(firstValue.w);
    expect(rowName.y).toBe(firstValue.y);
    // and the cells beside it stay blank
    expect(byId(b.shapes, 'c0-0').label).toBe('');
    expect(byId(b.shapes, 'c0-1').label).toBe('');
    // 5W1H's rows, by contrast, are the framework's own — those do arrive written
    expect(byId(buildBoard(fw('5w1h')).shapes, 'r0').label).toBe('When');
  });

  it('never arrives with example content the user would have to delete', () => {
    for (const framework of FRAMEWORKS) {
      const written = buildBoard(framework)
        .shapes.filter((s) => s.kind === 'rect' && s.label !== '')
        .map((s) => s.label);
      // the only written cells are the row names the framework itself declares
      expect(written).toEqual(framework.rowLabels ?? []);
    }
  });

  it('takes its row count from the row names when it has them', () => {
    expect(buildBoard(fw('5w1h')).shapes.filter((s) => s.id.startsWith('r'))).toHaveLength(6);
    expect(buildBoard(fw('priority')).shapes.filter((s) => s.id.startsWith('r'))).toHaveLength(2);
    // 緊急度 × 重要度 is a real matrix: both axes named, four cells
    expect(byId(buildBoard(fw('priority')).shapes, 'corner').label).toBe('重要度 ＼ 緊急度');
    expect(buildBoard(fw('priority')).shapes.filter((s) => /^c\d/.test(s.id))).toHaveLength(4);
  });

  it('lays the table out in aligned rows and columns', () => {
    const b = buildBoard(fw('options'));
    const row0 = ['c0-0', 'c0-1', 'c0-2'].map((id) => byId(b.shapes, id));
    const col0 = ['c0-0', 'c1-0', 'c2-0'].map((id) => byId(b.shapes, id));
    for (const cell of row0) expect(cell.y).toBe(row0[0].y);
    for (const cell of col0) expect(cell.x).toBe(col0[0].x);
    expect(row0[0].x + row0[0].w).toBeLessThanOrEqual(row0[1].x);
    expect(col0[0].y + col0[0].h).toBeLessThanOrEqual(col0[1].y);
    // every heading sits above its own column, clear of the first row of cells
    b.shapes
      .filter((s) => s.kind === 'text' && s.id.startsWith('h'))
      .forEach((heading, i) => {
        expect(heading.x).toBe(byId(b.shapes, `c0-${i}`).x);
        expect(heading.y + heading.h).toBeLessThanOrEqual(byId(b.shapes, 'c0-0').y);
      });
  });

  it('leaves room above the headings for a title the user types over the name', () => {
    // The insert flow opens the title for editing and a frame doesn't resize on commit, so the
    // room has to be measured for a typed-in theme, not for the framework's own short name.
    for (const framework of FRAMEWORKS) {
      const b = buildBoard(framework);
      const board = b.shapes[0];
      const firstHeading = b.shapes.find((s) => s.kind === 'text') as Shape;
      expect(firstHeading.y).toBeGreaterThanOrEqual(board.y + FRAME_LABEL_PAD_Y + 2 * FONT_LINE_H.l);
    }
  });

  it('keeps everything inside the frame, for every framework', () => {
    for (const framework of FRAMEWORKS) {
      const [outer, ...rest] = buildBoard(framework).shapes;
      for (const s of rest) {
        expect(s.x).toBeGreaterThanOrEqual(outer.x);
        expect(s.y).toBeGreaterThanOrEqual(outer.y);
        expect(s.x + s.w).toBeLessThanOrEqual(outer.x + outer.w);
        expect(s.y + s.h).toBeLessThanOrEqual(outer.y + outer.h);
      }
    }
  });

  it('stays quiet: colour on the headings only, never on a cell', () => {
    for (const framework of FRAMEWORKS) {
      const b = buildBoard(framework);
      for (const s of b.shapes) expect(s.filled).toBeUndefined();
      for (const cell of b.shapes.filter((s) => s.kind === 'rect')) expect(cell.color).toBeUndefined();
      b.shapes
        .filter((s) => s.kind === 'text' && s.id.startsWith('h'))
        .forEach((heading, i) => expect(heading.color).toBe(paletteHex(framework.columns[i].color)));
    }
    // a column that is merely "the next one" keeps the theme default
    expect(buildBoard(fw('options')).shapes.filter((s) => s.kind === 'text').every((s) => !s.color)).toBe(true);
  });

  it('is filled in from the title, along each row: that is the Tab order', () => {
    const doc = docOf(fw('proscons'));
    expect(frameCardOrder(doc, 'board')).toEqual([
      'board',
      'corner', 'h0', 'h1',
      'r0', 'c0-0', 'c0-1',
      'r1', 'c1-0', 'c1-1',
      'r2', 'c2-0', 'c2-1',
    ]);
    // reachable from anywhere in the table, not just from the frame
    expect(frameCardOrder(doc, 'c1-1')).toEqual(frameCardOrder(doc, 'board'));
  });

  it('moves as one table but stays editable cell by cell', () => {
    const b = buildBoard(fw('proscons'));
    const doc: Doc = { shapes: b.shapes, connectors: b.connectors };
    // dragging the frame takes the whole table with it
    expect(new Set(frameContainedIds(doc, ['board']))).toEqual(new Set(b.shapes.map((s) => s.id)));
    // no groupId anywhere: a cell must stay individually selectable
    for (const s of b.shapes) expect(s.groupId).toBeUndefined();
  });
});
