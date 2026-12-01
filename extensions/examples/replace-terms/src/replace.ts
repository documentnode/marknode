import type { Context } from 'marknode';
import { MAX_MATCHES, buildReplaceQueries, collectChanges, describeSearchLimit, loadTerms } from './terms';

export default async function (context: Context): Promise<void> {
  const startedAtMs = Date.now();
  const queries = buildReplaceQueries(loadTerms(context.extension));
  const collected = collectChanges(context.doc, queries, { node: context.target ?? undefined, startedAtMs });
  const { searchStopReason } = collected;
  if (collected.matches.length === 0) {
    context.ui.toast(
      searchStopReason !== null
        ? `The search stopped early to stay within ${describeSearchLimit(searchStopReason)}, before finding a change; run Replace terms on a smaller section`
        : collected.moreMayRemain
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
    ...(searchStopReason !== null
      ? { note: `Showing the first ${items.length}; the search stopped early to stay within ${describeSearchLimit(searchStopReason)}. Run again for the rest` }
      : collected.moreMayRemain
        ? { note: `Showing the first ${items.length}; run again for the rest` }
        : {}),
  });
  if (accepted === null || accepted.length === 0) {
    return;
  }
  context.doc.replaceText(accepted.map(({ range, replacement }) => ({ range, text: replacement })));
}
