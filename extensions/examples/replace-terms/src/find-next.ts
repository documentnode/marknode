import type { Context } from 'marknode';
import { buildQueries, collectMatches, loadTerms } from './terms';

export default async function (context: Context): Promise<void> {
  const queries = buildQueries(loadTerms(context.extension));
  const { matches } = collectMatches(context.doc, queries);
  if (matches.length === 0) {
    context.ui.toast('No terms found');
    return;
  }
  const selectionEnd = context.selection?.range.end ?? { line: 0, column: 0 };
  const nextMatch = matches.find(({ range }) =>
    range.start.line > selectionEnd.line || (range.start.line === selectionEnd.line && range.start.column >= selectionEnd.column))
    ?? matches[0];
  context.ui.select(nextMatch.range);
}
