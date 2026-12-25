import type { XmlElement } from '../svgImport';

/** Just enough XML for the tests: the app uses the browser's DOMParser. */
export function parseTestXml(text: string): XmlElement {
  type Node = XmlElement & { children: Node[]; textContent: string };
  const root: Node[] = [];
  const stack: Node[] = [];
  const token = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^[>]*(?:\[[\s\S]*?\])?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  for (let m = token.exec(text); m; m = token.exec(text)) {
    const [, cdata, close, open, attributes, selfClosing, chars] = m;
    const parent = stack[stack.length - 1];
    if (open) {
      const values = new Map(
        [...attributes.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((a) => [a[1], a[2] ?? a[3]])
      );
      const node: Node = {
        localName: open.replace(/^\w+:/, ''),
        getAttribute: (name) => values.get(name) ?? null,
        children: [],
        textContent: '',
      };
      (parent ? parent.children : root).push(node);
      if (!selfClosing) stack.push(node);
    } else if (close) {
      stack.pop();
    } else if (parent) {
      parent.textContent += cdata ?? chars ?? '';
    }
  }
  return root[0];
}
