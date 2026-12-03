import type { Context } from 'marknode';
import { buildFindNextSearch, findFirstTermMatch, loadTerms } from './terms';

export default async function (context: Context): Promise<void> {
  const search = buildFindNextSearch(loadTerms(context.extension));
  const selectionEnd = context.selection?.range.end;
  // The scan restarts at a match end, so searching from the end of the selection finds what follows it; none left wraps to the first term.
  // Without a selection the first search already starts at the document start, so a wrap would repeat it.
  const match = findFirstTermMatch(context.doc, search, selectionEnd) ?? (selectionEnd === undefined ? null : findFirstTermMatch(context.doc, search));
  if (match === null) {
    context.ui.toast('No terms found');
    return;
  }
  context.ui.select(match.range);
}
