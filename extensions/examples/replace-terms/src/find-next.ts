import type { Context } from 'marknode';
import { buildFindNextSearch, findFirstTermMatch, loadTerms } from './terms';

export default async function (context: Context): Promise<void> {
  const search = buildFindNextSearch(loadTerms(context.extension));
  const selectionEnd = context.selection?.range.end ?? { line: 0, column: 0 };
  // The scan restarts at a match end, so searching from the end of the selection finds what follows it; none left wraps to the first term.
  const match = findFirstTermMatch(context.doc, search, selectionEnd) ?? findFirstTermMatch(context.doc, search);
  if (match === null) {
    context.ui.toast('No terms found');
    return;
  }
  context.ui.select(match.range);
}
