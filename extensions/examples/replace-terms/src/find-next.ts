import type { Context } from 'marknode';
import { FIND_NEXT_CALLS_BESIDES_SEARCHES, buildQueries, comparePositions, findTermMatches, loadTerms } from './terms';

export default async function (context: Context): Promise<void> {
  const queries = buildQueries(loadTerms(context.extension), FIND_NEXT_CALLS_BESIDES_SEARCHES);
  const { matches } = findTermMatches(context.doc, queries);
  if (matches.length === 0) {
    context.ui.toast('No terms found');
    return;
  }
  const selectionEnd = context.selection?.range.end ?? { line: 0, column: 0 };
  const nextMatch = matches.find(({ range }) => comparePositions(range.start, selectionEnd) >= 0) ?? matches[0];
  context.ui.select(nextMatch.range);
}
