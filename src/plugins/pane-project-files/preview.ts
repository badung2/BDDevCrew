// The first meta sets policy before the preview body ever enters a browsing context.
const POLICY = [
  "default-src 'none'", "style-src 'unsafe-inline'", 'img-src data:',
  "script-src 'none'", "connect-src 'none'", "font-src 'none'", "form-action 'none'",
  "object-src 'none'", "frame-src 'none'", "base-uri 'none'",
].join('; ');
const DROP = 'script, iframe, frame, frameset, object, embed, applet, portal, meta, base, link, svg, math, noscript, template';

export function makeStaticPreview(source: string): string {
  // Template contents are inert, unlike parsing attacker HTML into an offscreen document.
  const template = document.createElement('template');
  template.innerHTML = source;
  for (const el of Array.from(template.content.querySelectorAll(DROP))) el.remove();
  for (const form of Array.from(template.content.querySelectorAll('form'))) {
    form.replaceWith(...Array.from(form.childNodes));
  }
  for (const el of Array.from(template.content.querySelectorAll('*'))) {
    if (/^(?:INPUT|SELECT|TEXTAREA|BUTTON)$/.test(el.tagName)) el.setAttribute('disabled', '');
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || /^(?:href|xlink:href|srcset|ping|action|formaction|background|poster)$/.test(name)
        || (name === 'src' && !(el.tagName === 'IMG' && /^data:image\/(?:png|jpe?g|webp|gif|bmp|avif);base64,[a-z0-9+/=\s]+$/i.test(attr.value)))) {
        el.removeAttribute(attr.name);
      }
    }
  }
  return '<!doctype html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="'
    + POLICY + '"></head><body>' + template.innerHTML + '</body></html>';
}
