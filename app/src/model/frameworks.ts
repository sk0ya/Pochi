import { FRAME_LABEL_PAD_Y, shapeLabelLines } from './doc';
import { PALETTE } from './palette';
import { FONT_LINE_H } from './types';
import type { Connector, FontSize, Shape } from './types';

/** Custom drag-and-drop MIME type the framework panel (drag source) and Canvas (drop target)
 * agree on to identify "a framework id is being dragged" — see FrameworkSidebar.tsx /
 * Canvas.tsx. Kept distinct from TEMPLATE_DRAG_MIME so a drop lands on the right builder. */
export const FRAMEWORK_DRAG_MIME = 'application/x-pochi-framework';

/** One column of a board.
 *
 * `color` is a key into the shared shape palette (model/palette.ts) — so a board's colors are
 * ones the color picker can round-trip — and is **optional on purpose**. It tints the column's
 * heading only, and only where the colour carries meaning (Pros green vs Cons red); a column
 * that is merely "the next one" (案A/案B/案C) stays at the theme default, because a board where
 * everything is coloured is a board where no colour tells you anything. */
export interface FrameworkColumn {
  label: string;
  color?: string;
}

/** A ready-made thinking frame from everyday work, as a **table**: a heading per column, and a
 * row per thing being compared or listed.
 *
 * Every framework is that one shape; what differs is what the axes are. A comparison needs the
 * things it compares *written down* — a grid of anonymous boxes is not a comparison — so a
 * framework whose rows mean something (Pros/Cons weighed per 観点, 5W1H's six questions, a
 * 重要度×緊急度 matrix) declares `rowHeader` and gets a leading column naming each row, filled
 * in from `rowLabels` where the framework fixes those names. A framework whose rows are just
 * "one more entry" (KPT, 議事録) leaves both out and gets plain columns.
 *
 * Adding a framework is a new entry in FRAMEWORKS below and nothing else: the panel's cards,
 * their previews, the insert path, the drag payload and the Tab order all come off this data. */
export interface Framework {
  id: string;
  /** Card label in the panel, and the board's own title. */
  name: string;
  /** Tooltip on the card, saying what the frame is for. */
  description: string;
  columns: FrameworkColumn[];
  /** Heading of the leading row-name column; omitted = no such column. Doubles as the table's
   * top-left corner cell, so a matrix can name both axes there ("重要度 ＼ 緊急度"). */
  rowHeader?: string;
  /** Row names to fill down that column, and the row count. **Only for names the framework
   * itself fixes** — 5W1H's six questions, a matrix's axis — never examples of what the user
   * might write. A suggested 観点 ("コスト", "工数") is content the user did not ask for and
   * would have to delete, so those rows ship blank. */
  rowLabels?: string[];
  /** Blank rows when `rowLabels` isn't given; default DEFAULT_ROWS. */
  rows?: number;
}

export const FRAMEWORKS: Framework[] = [
  {
    id: 'proscons',
    name: 'Pros / Cons',
    description: '観点ごとに賛成・反対を書き出して決める',
    rowHeader: '観点',
    columns: [
      { label: 'Pros', color: 'green' },
      { label: 'Cons', color: 'red' },
    ],
  },
  {
    id: 'options',
    name: '案の比較',
    description: '観点ごとに複数の案を見比べる',
    rowHeader: '観点',
    columns: [{ label: '案A' }, { label: '案B' }, { label: '案C' }],
  },
  {
    id: 'cause',
    name: '課題 → 原因 → 対策',
    description: '課題ごとに、原因と打ち手を横に並べる',
    columns: [
      { label: '課題', color: 'red' },
      { label: '原因' },
      { label: '対策', color: 'green' },
    ],
  },
  {
    id: 'kpt',
    name: 'KPT',
    description: 'ふりかえり: 続けること / 問題 / 次に試すこと',
    columns: [
      { label: 'Keep', color: 'green' },
      { label: 'Problem', color: 'red' },
      { label: 'Try', color: 'blue' },
    ],
  },
  {
    id: 'minutes',
    name: '議事録',
    description: '会議の結論・持ち帰り・TODOを分けて残す',
    columns: [
      { label: '決まったこと', color: 'green' },
      { label: '持ち帰り・保留' },
      { label: 'TODO (誰が・いつまでに)', color: 'blue' },
    ],
  },
  {
    id: 'scope',
    name: 'やる / やらない',
    description: '今回の範囲をはっきりさせる',
    columns: [{ label: '今回やること', color: 'green' }, { label: '今回はやらないこと' }],
  },
  {
    id: 'priority',
    name: '緊急度 × 重要度',
    description: 'タスクを4象限に振り分ける',
    rowHeader: '重要度 ＼ 緊急度',
    rowLabels: ['重要', '重要でない'],
    columns: [
      { label: '緊急', color: 'red' },
      { label: '緊急でない', color: 'blue' },
    ],
  },
  {
    id: '5w1h',
    name: '5W1H',
    description: '抜けなく伝えるための6項目',
    rowHeader: '項目',
    rowLabels: ['When', 'Where', 'Who', 'What', 'Why', 'How'],
    columns: [{ label: '内容' }],
  },
];

/** Blank rows a table gets when the framework doesn't name its rows. Enough to look like
 * something you fill in, few enough that the board doesn't arrive mostly empty. */
export const DEFAULT_ROWS = 3;

export function findFramework(id: string): Framework | undefined {
  return FRAMEWORKS.find((f) => f.id === id);
}

/** A column's accent, or undefined for "leave it at the theme default". */
export function paletteHex(key: string | undefined): string | undefined {
  if (key === undefined) return undefined;
  const color = PALETTE.find((c) => c.key === key);
  if (!color) throw new Error(`unknown palette color: ${key}`);
  return color.hex;
}

/** A built board, in local coordinates around the origin — the same {name, shapes, connectors}
 * shape a Template has, so INSERT_FRAMEWORK reuses the template insert path (fresh ids, offset
 * to the drop point) verbatim. */
export interface Board {
  name: string;
  shapes: Shape[];
  connectors: Connector[];
}

const CELL_W = 208;
const CELL_H = 48;
const CELL_GAP = 12;
/** The leading row-name column is narrower than a value column: it holds a short name
 * ("工数", "When"), not a sentence. */
const ROW_NAME_W = 152;
/** Height of the column-heading row (a text line, not a cell). */
const HEAD_H = 22;
const HEAD_GAP = 6;
const PAD = 16;
/** Headings and row names sit one size down from what is written into the cells, so the frame
 * reads as scaffolding and the content reads as content. */
const LABEL_SIZE: FontSize = 's';

/** Vertical room the board reserves above the table for its title.
 *
 * Measured from the title as it will actually wrap at that width (shapeLabelLines), but never
 * less than two lines: the insert flow opens the title for the user to replace with their own
 * theme, and a frame doesn't resize when its label is committed — so a room measured from the
 * framework's own short name would leave a typed-in theme's second line drawn straight over
 * the column headings. */
function titleRoom(label: string, w: number): number {
  const lines = shapeLabelLines({ id: '', kind: 'frame', x: 0, y: 0, w, h: 0, label, fontSize: 'l' });
  return FRAME_LABEL_PAD_Y * 2 + Math.max(lines.length, 2) * FONT_LINE_H.l;
}

/** Builds the board: a frame titled with the framework's name, holding a heading per column
 * and a grid of cells — plus, where the framework declares `rowHeader`, a leading column for
 * the row names.
 *
 * The only text a board arrives with is the framework's own structure — the headings, and the
 * row names where the framework fixes them. Everything the user came to write, the 観点 of a
 * comparison included, arrives blank: text they did not ask for is text they have to delete.
 *
 * The whole board is filled in without the mouse: INSERT_FRAMEWORK opens the title for editing
 * and Tab walks from there through the headings and then along each row (see frameCardOrder in
 * model/doc.ts, which orders by position).
 *
 * Nothing carries a `groupId` on purpose. The frame already drags its contents along
 * (frameContainedIds in model/doc.ts), so moving the frame moves the whole table — while
 * leaving each cell individually selectable, which a group would not. */
export function buildBoard(fw: Framework): Board {
  const rows = fw.rowLabels?.length ?? fw.rows ?? DEFAULT_ROWS;
  const named = fw.rowHeader !== undefined;
  const gridW = fw.columns.length * CELL_W + (fw.columns.length - 1) * CELL_GAP;
  const outerW = PAD * 2 + (named ? ROW_NAME_W + CELL_GAP : 0) + gridW;
  const headY = titleRoom(fw.name, outerW);
  const bodyY = headY + HEAD_H + HEAD_GAP;
  const outerH = bodyY + rows * CELL_H + (rows - 1) * CELL_GAP + PAD;
  const columnX = (i: number) => PAD + (named ? ROW_NAME_W + CELL_GAP : 0) + i * (CELL_W + CELL_GAP);
  const rowY = (j: number) => bodyY + j * (CELL_H + CELL_GAP);

  // Array order is draw order: the frame goes behind everything it holds.
  const shapes: Shape[] = [
    { id: 'board', kind: 'frame', x: 0, y: 0, w: outerW, h: outerH, label: fw.name, fontSize: 'l' },
  ];
  // Headings are text, not boxes — a heading that looked like a cell would invite writing the
  // content into it.
  if (named) {
    shapes.push({
      id: 'corner',
      kind: 'text',
      x: PAD,
      y: headY,
      w: ROW_NAME_W,
      h: HEAD_H,
      label: fw.rowHeader as string,
      fontSize: LABEL_SIZE,
    });
  }
  fw.columns.forEach((column, i) => {
    shapes.push({
      id: `h${i}`,
      kind: 'text',
      x: columnX(i),
      y: headY,
      w: CELL_W,
      h: HEAD_H,
      label: column.label,
      fontSize: LABEL_SIZE,
      color: paletteHex(column.color),
    });
  });
  for (let j = 0; j < rows; j++) {
    if (named) {
      shapes.push({
        id: `r${j}`,
        kind: 'rect',
        x: PAD,
        y: rowY(j),
        w: ROW_NAME_W,
        h: CELL_H,
        label: fw.rowLabels?.[j] ?? '',
        fontSize: LABEL_SIZE,
      });
    }
    fw.columns.forEach((_, i) => {
      shapes.push({
        id: `c${j}-${i}`,
        kind: 'rect',
        x: columnX(i),
        y: rowY(j),
        w: CELL_W,
        h: CELL_H,
        label: '',
      });
    });
  }
  return { name: fw.name, shapes, connectors: [] };
}
