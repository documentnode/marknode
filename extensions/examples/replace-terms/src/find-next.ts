import type { Context } from 'marknode';
import { buildFindNextQueries, comparePositions, findTermMatches, loadTerms } from './terms';

export default async function (context: Context): Promise<void> {
  const queries = buildFindNextQueries(loadTerms(context.extension));
  const selectionEnd = context.selection?.range.end ?? { line: 0, column: 0 };
  const { matches } = findTermMatches(context.doc, queries, selectionEnd);
  if (matches.length === 0) {
    context.ui.toast('No terms found');
    return;
  }
  const nextMatch = matches.find(({ range }) => comparePositions(range.start, selectionEnd) >= 0) ?? matches[0];
  context.ui.select(nextMatch.range);
}
