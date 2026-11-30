// Parsing inside template is inert. Recreate only safe text/structure in a new document.
// Never adopt original source elements, attributes, scripts, links or forms.
const allowed = new Set('a abbr article aside b blockquote br caption code dd details div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i kbd li main mark nav ol p pre s samp section small span strong sub summary sup table tbody td th thead time tr u ul var'.split(' '));
const discard = new Set('head script style link meta base iframe frame object embed svg math template noscript'.split(' '));

export function renderStaticPreview(html: string): string {
  const source = document.createElement('template');
  source.innerHTML = html;
  const result = document.createElement('div');
  let nodes = 0;
  const copy = (from: ParentNode, to: HTMLElement, depth: number) => {
    if (depth > 64) return;
    for (const node of from.childNodes) {
      if (++nodes > 12_000) return;
      if (node.nodeType === Node.TEXT_NODE) { to.append(node.textContent ?? ''); continue; }
      if (!(node instanceof Element)) continue;
      const tag = node.localName;
      if (discard.has(tag)) continue;
      if (!allowed.has(tag)) { copy(node, to, depth + 1); continue; }
      const safe = document.createElement(tag);
      copy(node, safe, depth + 1);
      to.append(safe);
    }
  };
  copy(source.content, result, 0);
  return "<!doctype html><meta charset=utf-8><meta http-equiv=Content-Security-Policy content=\"default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'\"><style>body{font:14px system-ui;overflow-wrap:anywhere;padding:1rem;color-scheme:light dark}pre{white-space:pre-wrap}td,th{padding:.2em .5em}</style>" + result.innerHTML;
}
