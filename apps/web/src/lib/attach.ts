import { api, getToken } from './api';

export async function uploadFile(file: File, ownerType: string, ownerId: string, caption?: string): Promise<string> {
  const fd = new FormData();
  fd.set('file', file);
  fd.set('owner_type', ownerType);
  fd.set('owner_id', ownerId);
  if (caption) fd.set('caption', caption);
  const r = await api.post<{ id: string }>('/attachments', fd);
  return r.id;
}

/** 附件需帶權杖讀取，以 blob URL 開啟 */
export async function openAttachment(id: string) {
  const res = await fetch(`/api/v1/attachments/${id}/content`, { headers: { authorization: `Bearer ${getToken()}` } });
  if (!res.ok) throw new Error('無法開啟附件');
  const url = URL.createObjectURL(await res.blob());
  window.open(url, '_blank');
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
