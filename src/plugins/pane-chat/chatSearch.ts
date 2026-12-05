export function findChatMatches(text: string, query: string) {
  if (!query) return [];
  const literal = query.replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&');
  return Array.from(text.matchAll(new RegExp(literal, 'giu')), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
}

export function cycleChatMatch(index: number, step: 1 | -1, total: number) {
  return total ? (Math.min(index, total - 1) + step + total) % total : 0;
}

export function collectChatRanges(transcript: HTMLElement, query: string): Range[] {
  const ranges: Range[] = [];
  for (const body of transcript.querySelectorAll('[data-msg-anchor-id] [data-chat-search-text]')) {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const nodes: { node: Text; end: number }[] = [];
    let text = '';
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      if (!node.length) continue;
      text += node.data;
      nodes.push({ node, end: text.length });
    }
    let index = 0;
    for (const { start, end } of findChatMatches(text, query)) {
      while (nodes[index].end <= start) index++;
      const range = document.createRange();
      range.setStart(nodes[index].node, start - nodes[index].end + nodes[index].node.length);
      while (nodes[index].end < end) index++;
      range.setEnd(nodes[index].node, end - nodes[index].end + nodes[index].node.length);
      ranges.push(range);
    }
  }
  return ranges.reverse();
}

function revealDelta(start: number, end: number, min: number, max: number) {
  if (start < min || end - start > max - min) return start - min;
  return Math.max(0, end - max);
}

export function scrollChatMatchIntoView(range: Range) {
  const node = range.commonAncestorContainer;
  const doc = node.ownerDocument;
  const view = doc?.defaultView;
  if (!doc || !view) return;
  const { left, right, top, bottom } = range.getBoundingClientRect();
  let movedX = 0;
  let movedY = 0;
  const scrollable = /^(auto|scroll|overlay|hidden)$/;
  for (let el = node.nodeType === 1 ? node as Element : node.parentElement; el; el = el.parentElement) {
    const root = el === doc.scrollingElement;
    const style = view.getComputedStyle(el);
    const width = root ? doc.documentElement.clientWidth : el.clientWidth;
    const height = root ? doc.documentElement.clientHeight : el.clientHeight;
    const roomX = Math.max(0, el.scrollWidth - width);
    const roomY = Math.max(0, el.scrollHeight - height);
    const canX = roomX > 0 && (root || scrollable.test(style.overflowX));
    const canY = roomY > 0 && (root || scrollable.test(style.overflowY));
    if (!canX && !canY) continue;
    const rect = el.getBoundingClientRect();
    const x = root ? 0 : rect.left + el.clientLeft;
    const y = root ? 0 : rect.top + el.clientTop;
    const rtl = style.direction === 'rtl';
    const dx = canX ? Math.max((rtl ? -roomX : 0) - el.scrollLeft,
      Math.min((rtl ? 0 : roomX) - el.scrollLeft, revealDelta(left - movedX, right - movedX, x, x + width))) : 0;
    const dy = canY ? Math.max(-el.scrollTop,
      Math.min(roomY - el.scrollTop, revealDelta(top - movedY, bottom - movedY, y, y + height))) : 0;
    if (!dx && !dy) continue;
    el.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    // Project the clamped offsets against the original range rect for outer ancestors.
    movedX += dx;
    movedY += dy;
  }
}
