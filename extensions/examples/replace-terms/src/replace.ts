import type { Context } from 'marknode';
import { MAX_MATCHES, buildQueries, collectMatches, loadTerms } from './terms';

export default async function (context: Context): Promise<void> {
  const queries = buildQueries(loadTerms(context.extension));
  const collected = collectMatches(context.doc, queries, context.target ?? undefined);
  const changes = collected.matches.filter((match) => match.text !== match.term.replacement);
  if (changes.length === 0) {
    context.ui.toast('No terms to replace');
    return;
  }
  const items = changes.map(({ range, term }) => ({
    range,
    replacement: term.replacement,
    label: term.replacement,
    ...(term.note === '' ? {} : { detail: term.note }),
  }));
  const accepted = context.ui.review(items, {
    title: 'Replace terms',
    applyLabel: 'Replace',
    ...(collected.truncated ? { note: `Showing the first ${MAX_MATCHES}; run again for the rest` } : {}),
  });
  if (accepted === null || accepted.length === 0) {
    return;
  }
  context.doc.replaceText(accepted.map(({ range, replacement }) => ({ range, text: replacement })));
}
