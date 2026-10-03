// Clone downloads require the CURRENT admin session, not just a rotating
// customer download key. Keep headers out of URLs and leave customer links alone.
export async function downloadClone(event: MouseEvent, url: string) {
  if (localStorage.getItem('serverStaffClone') !== 'true') return;
  event.preventDefault();
  try {
    const response = await fetch(url, { headers: {
      username: localStorage.getItem('accountEmail') || '', token: localStorage.getItem('token') || '',
    } });
    if (!response.ok) {
      const body = await response.json();
      window.alert(body.msg || 'Clone download was refused.');
      return;
    }
    const blobUrl = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = blobUrl;
    const disposition = response.headers.get('Content-Disposition') || '';
    link.download = disposition.match(/filename="?([^";]+)"?/)?.[1] || decodeURIComponent(new URL(url).pathname.split('/').pop() || 'clone.zip');
    link.click();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 30000);
  } catch { window.alert('Clone download failed.'); }
}
