/* The price deck prospects open from email buttons lives at /price-deck.
   Emails already sent point there, so the file and the route must not go away. */
import { readFileSync, statSync } from 'node:fs';
const root = new URL('../', import.meta.url);
const v = JSON.parse(readFileSync(new URL('vercel.json', root), 'utf8'));
const pdf = readFileSync(new URL('price-deck.pdf', root));
let bad = 0;
const check = (n, ok) => { console.log((ok ? '  PASS  ' : '  FAIL  ') + n); if (!ok) bad++; };
check('price-deck.pdf is a real PDF', pdf.subarray(0, 5).toString() === '%PDF-' && statSync(new URL('price-deck.pdf', root)).size > 100000);
check('/price-deck serves it', v.rewrites.some(r => r.source === '/price-deck' && r.destination === '/price-deck.pdf'));
check('search engines are told not to list it', v.headers.some(h => h.source.startsWith('/price-deck') && h.headers.some(x => x.key === 'X-Robots-Tag' && x.value === 'noindex')));
process.exit(bad ? 1 : 0);
