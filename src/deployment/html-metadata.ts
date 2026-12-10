import { parse, type DefaultTreeAdapterMap } from 'parse5';

export const metadataLimit = 1024 * 1024;

export function readHtmlMetadata(html: string) {
  const nodes: DefaultTreeAdapterMap['node'][] = [parse(html)];
  let title: string | undefined;
  let baseHref: string | undefined;
  let manifestHref: string | undefined;
  const iconHrefs: string[] = [];

  while (nodes.length) {
    const node = nodes.pop()!;
    if ('tagName' in node) {
      if (!title && node.tagName === 'title') {
        title = node.childNodes.map(child => 'value' in child ? child.value : '').join('').trim() || undefined;
      }
      const attr = (key: string) => node.attrs.find(field => field.name === key)?.value;
      if (node.tagName === 'base') baseHref ??= attr('href');
      if (node.tagName === 'link') {
        const href = attr('href');
        const rel = attr('rel')?.toLowerCase().split(/\s+/u);
        if (rel?.includes('manifest')) manifestHref ??= href;
        if (href && iconHrefs.length < 16 && rel?.some(value => ['icon', 'apple-touch-icon', 'apple-touch-icon-precomposed'].includes(value))) {
          iconHrefs.push(href);
        }
      }
    }
    if ('childNodes' in node) {
      for (let index = node.childNodes.length - 1; index >= 0; index--) nodes.push(node.childNodes[index]!);
    }
  }

  return { title, baseHref, manifestHref, iconHrefs };
}
