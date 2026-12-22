import { isDesktop, saveTextFile } from './platform';

/** Saves a document as a .md file. Returns false when the person cancelled the Save window (desktop). */
export async function saveMarkdown(title: string, markdown: string): Promise<boolean> {
  const name = `${title.replace(/[\\/:*?"<>|]+/g, '').trim() || 'document'}.md`;
  if (isDesktop) return saveTextFile(name, markdown);
  const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}
