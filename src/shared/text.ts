/**
 * 路径 / 长文本的显示缩写：超长时省略**中间**、保留首尾（盘符 / 文件名）。
 * 纯逻辑，供导出结果区与验证脚本共用。
 */
export function truncateMiddle(text: string, maxLength: number): string {
  if (maxLength < 4) return text.length > maxLength ? text.slice(0, Math.max(1, maxLength)) : text;
  if (text.length <= maxLength) return text;
  const keep = maxLength - 1; // 一个字符留给省略号
  const head = Math.ceil(keep / 2);
  const tail = Math.floor(keep / 2);
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}
