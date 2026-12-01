import type { Context } from 'marknode';
import { MAX_MATCHES, REPLACE_CALLS_BESIDES_SEARCHES, buildQueries, collectChanges, loadTerms } from './terms';

export default async function (context: Context): Promise<void> {
  const queries = buildQueries(loadTerms(context.extension), REPLACE_CALLS_BESIDES_SEARCHES);
  const collected = collectChanges(context.doc, queries, context.target ?? undefined);
  if (collected.matches.length === 0) {
    context.ui.toast(
      collected.moreMayRemain
        ? `The first ${MAX_MATCHES} matches need no change; run Replace terms on a smaller section to reach the rest`
        : 'No terms to replace',
    );
    return;
  }
  const items = collected.matches.map(({ range, term }) => ({
    range,
    replacement: term.replacement,
    label: term.replacement,
    ...(term.note === '' ? {} : { detail: term.note }),
  }));
  const accepted = context.ui.review(items, {
    title: 'Replace terms',
    applyLabel: 'Replace',
    ...(collected.moreMayRemain ? { note: `Showing the first ${MAX_MATCHES}; run again for the rest` } : {}),
  });
  if (accepted === null || accepted.length === 0) {
    return;
  }
  context.doc.replaceText(accepted.map(({ range, replacement }) => ({ range, text: replacement })));
}
