import type { Context } from 'marknode';
import { buildFindNextQueries, comparePositions, describeSearchLimit, findTermMatches, loadTerms } from './terms';

export default async function (context: Context): Promise<void> {
  const startedAtMs = Date.now();
  const queries = buildFindNextQueries(loadTerms(context.extension));
  const selectionEnd = context.selection?.range.end ?? { line: 0, column: 0 };
  const { matches, searchStopReason } = findTermMatches(context.doc, queries, selectionEnd, { startedAtMs });
  const matchAtOrAfterSelection = matches.find(({ range }) => comparePositions(range.start, selectionEnd) >= 0);
  if (matchAtOrAfterSelection === undefined && searchStopReason !== null) {
    // The list ends where the search stopped, not where the document does: wrapping to the first term would skip the ones between.
    context.ui.toast(`The search stopped early to stay within ${describeSearchLimit(searchStopReason)}, before finding a term after the selection`);
    return;
  }
  if (matches.length === 0) {
    context.ui.toast('No terms found');
    return;
  }
  context.ui.select((matchAtOrAfterSelection ?? matches[0]).range);
}
