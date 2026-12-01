/**
 * scripts/markdown.ts
 *
 * Markdown helpers for the documentation generators.
 */

/**
 * Escapes text for one cell of a GitHub table. Backslashes are escaped together with pipes: with
 * only the pipe escaped, `\|` becomes an escaped backslash and a pipe that ends the cell.
 */
export function escapeTableCell(text: string): string {
  return text.replace(/[\\|]/g, "\\$&").replace(/\r\n?|\n/g, " ");
}
