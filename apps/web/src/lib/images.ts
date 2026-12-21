import { getAccessToken } from './api';
import { serverUrl } from './platform';

/** Uploads an image for a document; returns the address to put in the document, or null (with an alert). */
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
      alert(body.message ?? 'The image could not be uploaded');
      return null;
    }
    return body.url;
  } catch {
    alert('The image could not be uploaded. Check your connection.');
    return null;
  }
}
