/* The price deck prospects open from email buttons lives at /price-deck.
   Emails already sent point there, so the file and the route must not go away. */
import { readFileSync, statSync } from 'node:fs';
import { isHostedDeck, HOSTED_DECK_URL } from '../supabase/functions/_shared/sales-deck.mjs';
const root = new URL('../', import.meta.url);
const v = JSON.parse(readFileSync(new URL('vercel.json', root), 'utf8'));
const pdf = readFileSync(new URL('price-deck.pdf', root));
let bad = 0;
const check = (n, ok) => { console.log((ok ? '  PASS  ' : '  FAIL  ') + n); if (!ok) bad++; };
check('price-deck.pdf is a real PDF', pdf.subarray(0, 5).toString() === '%PDF-' && statSync(new URL('price-deck.pdf', root)).size > 100000);
check('/price-deck serves it', v.rewrites.some(r => r.source === '/price-deck' && r.destination === '/price-deck.pdf'));
check('search engines are told not to list it', v.headers.some(h => h.source.startsWith('/price-deck') && h.headers.some(x => x.key === 'X-Robots-Tag' && x.value === 'noindex')));
const fn = readFileSync(new URL('supabase/functions/quote-decks/index.ts', root), 'utf8');
check('the automatic email can attach the live deck', HOSTED_DECK_URL.endsWith('/price-deck.pdf') && (fn.match(/await downloadDeck\(String\(deck\.storage_path\)\)/g) || []).length === 2 && /fetch\(HOSTED_DECK_URL,/.test(fn));
check('no other address is fetched', isHostedDeck(HOSTED_DECK_URL) && !isHostedDeck(HOSTED_DECK_URL + '?x') && !isHostedDeck('https://evil.test/price-deck.pdf') && !isHostedDeck('good_liquid_capabilities/deck.pdf'));
process.exit(bad ? 1 : 0);
