import { confirmDialog } from '../components/Dialogs';
import { getAccessToken } from './api';
import { serverUrl } from './platform';

const failed = (message?: string) =>
  confirmDialog({ title: 'The image could not be uploaded', message, noCancel: true });

/** Uploads an image for a document; returns the address to put in the document, or null (after telling the person why). */
export async function uploadImage(docId: string, file: File): Promise<string | null> {
  const form = new FormData();
  form.append('file', file);
  try {
    const res = await fetch(`${serverUrl()}/api/docs/${docId}/attachments`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await getAccessToken()}` },
      body: form,
    });
    const body = (await res.json()) as { url?: string; message?: string };
    if (!res.ok || !body.url) {
      await failed(body.message);
      return null;
    }
    return body.url;
  } catch {
    await failed('Check your connection and try again.');
    return null;
  }
}
