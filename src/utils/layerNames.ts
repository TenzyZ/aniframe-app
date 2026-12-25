import { t } from '../i18n';

/** What a text layer is called after its words. */
export function textLayerName(text: string): string {
  return text.trim().replace(/\s+/g, ' ').slice(0, 22) || t('Text');
}

/** The next free "Name {n}" among `layers`, matching both the translated and the English prefix. */
export function nextNumberedName(layers: ReadonlyArray<{ name: string }>, template: string): string {
  const enPrefix = template.replace('{n}', '');
  const locPrefix = t(template, { n: '' });
  const prefixes = enPrefix === locPrefix ? [enPrefix] : [locPrefix, enPrefix];
  let count = 1;
  for (const l of layers) {
    const matched = prefixes.find((p) => l.name.startsWith(p));
    if (matched) {
      const num = parseInt(l.name.slice(matched.length), 10);
      if (!isNaN(num) && num >= count) count = num + 1;
    }
  }
  return t(template, { n: count });
}
