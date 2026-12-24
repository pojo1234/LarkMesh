/** A1 的列按 26 进制从 1 起算。调用方先校验渠道格式，再应用各自的单元格上限。 */
export function rangeSize(first: string, last = first) {
  const [left, top] = coordinates(first);
  const [right, bottom] = coordinates(last);
  return { rows: bottom - top + 1, columns: right - left + 1 };
}

/** 超大坐标不能用浮点近似计算，否则会把超限区域误判成一格。 */
function coordinates(cell: string) {
  const match = /^([A-Z]+)([1-9][0-9]*)$/.exec(cell);
  if (!match) throw new Error("单元格格式无效");
  const column = Array.from(match[1]!).reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0);
  const row = Number(match[2]);
  if (!Number.isSafeInteger(column) || !Number.isSafeInteger(row)) throw new Error("单元格坐标超限");
  return [column, row] as const;
}
